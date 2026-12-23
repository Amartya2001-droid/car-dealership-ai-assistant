const express = require('express');
const cors = require('cors');
const twilio = require('twilio');
const path = require('path');
const pkg = require('../package.json');

const config = require('./config');
const { summarizeLeads } = require('./storage');
const {
  listLeads,
  listFollowUps,
  listAppointments,
  appendLead,
  updateLeadById,
  updateAppointmentById
} = require('./dataStore');
const { generateAiReply, buildContext, buildLeadRecord, personaStyles } = require('./assistant');
const { queueFollowUp, runMorningDispatch, startFollowUpScheduler } = require('./followUp');
const { updateKnowledgeBaseFromSnapshot } = require('./knowledgeBase');
const { scheduleTestDrive } = require('./testDriveScheduler');
const { validateSimulatedCall, validateCallbackWindow } = require('./validation');
const { getPersistenceStatus } = require('./persistence');
const { getDashboardLinks, getDashboardStatus, getDashboardReadiness } = require('./dashboardMeta');
const { buildDashboardOverview } = require('./dashboardOverview');
const { buildProductionReadiness } = require('./productionReadiness');
const { buildDemoReadiness } = require('./demoReadiness');
const { getDemoScenario, listDemoScenarios, runDemoScenario, seedDemoData, resetDemoData } = require('./demoData');
const { buildDemoOverview } = require('./demoOverview');
const { buildDemoRunSheet } = require('./demoRunSheet');
const { buildLaunchChecklist } = require('./launchChecklist');
const { createTwilioWebhookGuard } = require('./twilioSecurity');
const { createNotFoundHandler, createErrorHandler } = require('./errorHandling');
const { parseAllowedOrigins, buildCorsOptions } = require('./corsPolicy');
const { createSecurityHeaders } = require('./securityHeaders');
const { createRateLimiter } = require('./rateLimiter');
const { createAdminAuthGuard } = require('./adminAuth');
const { registerGracefulShutdown } = require('./gracefulShutdown');
const { createRequestLogger } = require('./requestLogger');

const reactDashboardBuildDir = path.join(__dirname, '..', 'frontend', 'build');

const pushLifecycleEvent = (lead, status, note) => {
  const lifecycle = Array.isArray(lead.lifecycle) ? lead.lifecycle : [];
  return [...lifecycle, { status, at: new Date().toISOString(), note }];
};

const createApp = () => {
  const app = express();
  const adminAuthGuard = createAdminAuthGuard();

  app.use(createRequestLogger());
  app.use(cors(buildCorsOptions(parseAllowedOrigins(config.allowedOrigins))));
  app.use(createSecurityHeaders());
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json({ limit: '32kb' }));
  let core;
  app.use('/api', async (req, res, next) => {
    try {
      core ||= Promise.all([import('../app-core/api.mjs'), import('../app-core/local-store.mjs')]).then(([api, store]) => ({...api, db: store.localStore(config.dataDir)}));
      const {handleApi, db} = await core;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string' && !['content-length','host','cf-connecting-ip','x-real-ip'].includes(key)) headers.set(key, value);
      headers.set('x-real-ip', req.ip);
      const request = new Request(`${req.protocol}://${req.get('host')}${req.originalUrl}`, {method:req.method, headers, ...(!['GET','HEAD'].includes(req.method) ? {body: req.originalUrl.startsWith('/api/webhooks/twilio/') ? new URLSearchParams(req.body || {}).toString() : JSON.stringify(req.body || {})}: {})});
      const response = await handleApi(request, process.env, db);
      res.status(response.status);
      response.headers.forEach((value,key) => res.setHeader(key,value));
      res.send(await response.text());
    } catch (error) { next(error); }
  });
  app.use('/admin', adminAuthGuard);
  app.use('/simulate', adminAuthGuard);
  app.use(express.static(reactDashboardBuildDir));
  // Serve only landing assets; the retired dashboard must not be reachable
  // directly or through the legacy static file mount.
  for (const asset of ['dashboard.css', 'landing.css', 'landing.js']) {
    app.get('/dashboard-assets/' + asset, (_req, res) =>
      res.sendFile(path.join(__dirname, '..', 'public', asset)));
  }
  app.use('/ops-dashboard', express.static(reactDashboardBuildDir));

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'car-dealership-ai-assistant',
      version: pkg.version,
      time: new Date().toISOString()
    });
  });

  app.get('/config/personas', (_req, res) => {
    res.json({ personas: personaStyles });
  });

  app.get('/admin/runtime', (_req, res) => {
    res.json({
      version: pkg.version,
      storage: getPersistenceStatus(),
      timezone: config.dealershipTimezone,
      defaultPersona: config.defaultPersona
    });
  });

  app.get('/admin/dashboard-links', (_req, res) => {
    res.json({
      links: getDashboardLinks(config.baseUrl)
    });
  });

  app.get('/admin/dashboard-status', (_req, res) => {
    res.json(getDashboardStatus(config.baseUrl));
  });

  app.get('/admin/dashboard-readiness', (_req, res) => {
    res.json(getDashboardReadiness(config.baseUrl));
  });

  app.get('/admin/dashboard-overview', async (_req, res) => {
    const [leads, appointments, followups] = await Promise.all([
      listLeads(),
      listAppointments(),
      listFollowUps()
    ]);

    res.json(
      buildDashboardOverview({
        summary: {
          leads: summarizeLeads(leads),
          appointments: {
            total: appointments.length,
            confirmed: appointments.filter((item) => item.status === 'confirmed').length,
            pending: appointments.filter((item) => item.status !== 'confirmed').length
          },
          followups: {
            total: followups.length,
            queued: followups.filter((item) => item.status === 'queued').length,
            sent: followups.filter((item) => item.status === 'sent').length
          }
        },
        runtime: {
          version: pkg.version,
          storage: getPersistenceStatus(),
          timezone: config.dealershipTimezone,
          defaultPersona: config.defaultPersona
        },
        health: {
          status: 'ok',
          service: 'car-dealership-ai-assistant',
          version: pkg.version,
          time: new Date().toISOString()
        },
        readiness: getDashboardReadiness(config.baseUrl)
      })
    );
  });

  app.get('/admin/production-readiness', (_req, res) => {
    res.json(buildProductionReadiness({ baseUrl: config.baseUrl }));
  });

  app.get('/admin/demo-readiness', async (_req, res) => {
    const [leads, appointments, followups] = await Promise.all([
      listLeads(),
      listAppointments(),
      listFollowUps()
    ]);

    res.json(
      buildDemoReadiness({
        summary: {
          leads: summarizeLeads(leads),
          appointments: {
            total: appointments.length,
            confirmed: appointments.filter((item) => item.status === 'confirmed').length,
            pending: appointments.filter((item) => item.status !== 'confirmed').length
          },
          followups: {
            total: followups.length,
            queued: followups.filter((item) => item.status === 'queued').length,
            sent: followups.filter((item) => item.status === 'sent').length
          }
        },
        dashboard: getDashboardReadiness(config.baseUrl),
        production: buildProductionReadiness({ baseUrl: config.baseUrl }),
        baseUrl: config.baseUrl
      })
    );
  });

  app.get('/admin/demo-overview', async (_req, res) => {
    const [leads, appointments, followups] = await Promise.all([
      listLeads(),
      listAppointments(),
      listFollowUps()
    ]);

    const summary = {
      leads: summarizeLeads(leads),
      appointments: {
        total: appointments.length,
        confirmed: appointments.filter((item) => item.status === 'confirmed').length,
        pending: appointments.filter((item) => item.status !== 'confirmed').length
      },
      followups: {
        total: followups.length,
        queued: followups.filter((item) => item.status === 'queued').length,
        sent: followups.filter((item) => item.status === 'sent').length
      }
    };
    const production = buildProductionReadiness({ baseUrl: config.baseUrl });
    const readiness = buildDemoReadiness({
      summary,
      dashboard: getDashboardReadiness(config.baseUrl),
      production,
      baseUrl: config.baseUrl
    });
    const commands = {
      prepare: 'npm run demo:prepare',
      ready: 'npm run demo:ready',
      scenarioList: 'npm run demo:scenario',
      scenarioRunExample: 'npm run demo:scenario -- test-drive-booking',
      runSheetExample: 'npm run demo:run-sheet -- test-drive-booking',
      launchChecklist: 'npm run launch:checklist',
      verifyProduction: 'npm run verify:production-url'
    };
    const routes = {
      demoReadiness: `${config.baseUrl}/admin/demo-readiness`,
      productionReadiness: `${config.baseUrl}/admin/production-readiness`,
      demoScenarios: `${config.baseUrl}/admin/demo-scenarios`,
      demoRunSheetExample: `${config.baseUrl}/admin/demo/run-sheet/test-drive-booking`,
      launchChecklist: `${config.baseUrl}/admin/launch-checklist`,
      summary: `${config.baseUrl}/admin/summary`,
      dashboard: `${config.baseUrl}/dashboard`,
      opsDashboard: `${config.baseUrl}/ops-dashboard/`
    };
    const launchChecklist = buildLaunchChecklist({
      production,
      readiness,
      commands,
      routes
    });

    res.json(
      buildDemoOverview({
        readiness,
        production,
        scenarios: listDemoScenarios(),
        summary,
        commands,
        routes,
        launchChecklist
      })
    );
  });

  app.get('/admin/launch-checklist', async (_req, res) => {
    const [leads, appointments, followups] = await Promise.all([
      listLeads(),
      listAppointments(),
      listFollowUps()
    ]);

    const summary = {
      leads: summarizeLeads(leads),
      appointments: {
        total: appointments.length,
        confirmed: appointments.filter((item) => item.status === 'confirmed').length,
        pending: appointments.filter((item) => item.status !== 'confirmed').length
      },
      followups: {
        total: followups.length,
        queued: followups.filter((item) => item.status === 'queued').length,
        sent: followups.filter((item) => item.status === 'sent').length
      }
    };
    const production = buildProductionReadiness({ baseUrl: config.baseUrl });
    const readiness = buildDemoReadiness({
      summary,
      dashboard: getDashboardReadiness(config.baseUrl),
      production,
      baseUrl: config.baseUrl
    });

    res.json(
      buildLaunchChecklist({
        production,
        readiness,
        commands: {
          prepare: 'npm run demo:prepare',
          ready: 'npm run demo:ready',
          scenarioList: 'npm run demo:scenario',
          launchChecklist: 'npm run launch:checklist',
          verifyProduction: 'npm run verify:production-url'
        },
        routes: {
          demoReadiness: `${config.baseUrl}/admin/demo-readiness`,
          productionReadiness: `${config.baseUrl}/admin/production-readiness`,
          demoScenarios: `${config.baseUrl}/admin/demo-scenarios`,
          launchChecklist: `${config.baseUrl}/admin/launch-checklist`,
          opsDashboard: `${config.baseUrl}/ops-dashboard/`
        }
      })
    );
  });

  app.get('/admin/demo-scenarios', (_req, res) => {
    res.json({ scenarios: listDemoScenarios() });
  });

  app.get('/admin/demo/run-sheet/:scenarioId', (req, res) => {
    const scenario = getDemoScenario(req.params.scenarioId);

    if (!scenario) {
      res.status(404).json({
        error: 'Unknown demo scenario',
        availableScenarios: listDemoScenarios().map((item) => item.id)
      });
      return;
    }

    res.json(
      buildDemoRunSheet({
        scenario,
        baseUrl: config.baseUrl,
        routes: {
          scenarioRun: `${config.baseUrl}/admin/demo/scenarios/${scenario.id}/run`,
          dashboard: `${config.baseUrl}/dashboard`,
          demoOverview: `${config.baseUrl}/admin/demo-overview`,
          summary: `${config.baseUrl}/admin/summary`
        }
      })
    );
  });

  app.post('/admin/demo/reset', adminAuthGuard, async (_req, res) => {
    const result = await resetDemoData();
    res.json(result);
  });

  app.post('/admin/demo/seed', adminAuthGuard, async (req, res) => {
    const result = await seedDemoData({ reset: Boolean(req.body?.reset) });
    res.json(result);
  });

  app.post('/admin/demo/scenarios/:scenarioId/run', adminAuthGuard, async (req, res) => {
    const result = await runDemoScenario(req.params.scenarioId, {
      assistantReply: req.body?.assistantReply
    });
    res.json(result);
  });

  app.get('/', (_req, res) => {
    res.sendFile(path.join(reactDashboardBuildDir, 'index.html'));
  });

  app.get('/dashboard', (_req, res) => {
    res.redirect(302, '/ops-dashboard');
  });

  app.get('/ops-dashboard', (_req, res) => {
    res.sendFile(path.join(reactDashboardBuildDir, 'index.html'));
  });

  app.get('/showroom/:slug/brochure', (req, res) => {
    const { slug } = req.params;
    res.json({
      slug,
      type: 'brochure',
      title: `Digital brochure for ${slug}`,
      downloadUrl: `${config.baseUrl}/assets/${slug}.pdf`,
      generatedAt: new Date().toISOString()
    });
  });

  app.get('/showroom/:slug/walkaround', (req, res) => {
    const { slug } = req.params;
    res.json({
      slug,
      type: 'walkaround',
      videoUrl: `${config.baseUrl}/assets/${slug}.mp4`,
      generatedAt: new Date().toISOString()
    });
  });

  const twilioWebhookGuard = createTwilioWebhookGuard();

  app.post('/webhooks/twilio/voice', twilioWebhookGuard, (req, res) => {
    const voiceResponse = new twilio.twiml.VoiceResponse();
    const gather = voiceResponse.gather({
      input: 'speech',
      action: '/webhooks/twilio/voice/collect',
      method: 'POST',
      speechTimeout: 'auto'
    });

    gather.say(
      `Thanks for calling ${config.dealershipName}. Our sales team is currently offline. Please tell me your name and how I can help with inventory, pricing, or service.`
    );

    voiceResponse.redirect('/webhooks/twilio/voice');
    res.type('text/xml').send(voiceResponse.toString());
  });

  app.post('/webhooks/twilio/voice/collect', twilioWebhookGuard, async (req, res) => {
    const speechResult = req.body.SpeechResult || 'No speech captured.';
    const phone = req.body.From || 'unknown';
    const callerName = req.body.CallerName || null;
    const persona = req.query.persona || config.defaultPersona;
    const followUpOptIn = /yes|text me|follow up|contact me/i.test(speechResult);

    const context = buildContext(speechResult);
    const reply = await generateAiReply({
      callerName,
      callerInput: speechResult,
      persona,
      context
    });

    const lead = buildLeadRecord({
      phone,
      callerName,
      callerInput: speechResult,
      persona,
      consentFollowUp: followUpOptIn
    });

    await appendLead(lead);

    let appointment = null;
    if (lead.topic === 'test_drive') {
      appointment = await scheduleTestDrive(lead);
      const leadStatus = appointment.status === 'scheduled' ? 'scheduled' : 'pending_schedule';
      await updateLeadById(lead.id, {
        status: leadStatus,
        appointmentId: appointment.id,
        lifecycle: pushLifecycleEvent(lead, leadStatus, 'Test drive scheduling requested')
      });
    }

    if (lead.consentFollowUp) {
      await queueFollowUp(lead, reply);
    }

    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say(reply);
    if (appointment) {
      twiml.say('I have queued your test drive request and our team will confirm it next business day.');
    }
    twiml.say('Thank you. We will follow up next business day. Goodbye.');
    twiml.hangup();

    res.type('text/xml').send(twiml.toString());
  });

  const simulateCallRateLimiter = createRateLimiter();

  app.post('/simulate/call', simulateCallRateLimiter, async (req, res) => {
    const { phone, callerName, message, persona = config.defaultPersona, optInFollowUp = false } = req.body;

    const validation = validateSimulatedCall({ phone, message, persona, callerName, optInFollowUp });
    if (!validation.valid) {
      return res.status(400).json({ error: validation.errors.join(', ') });
    }

    const context = buildContext(message);
    const reply = await generateAiReply({
      callerName,
      callerInput: message,
      persona,
      context
    });

    const lead = buildLeadRecord({
      phone,
      callerName,
      callerInput: message,
      persona,
      consentFollowUp: optInFollowUp
    });

    await appendLead(lead);
    let responseLead = lead;

    let appointment = null;
    if (lead.topic === 'test_drive') {
      appointment = await scheduleTestDrive(lead);
      const leadStatus = appointment.status === 'scheduled' ? 'scheduled' : 'pending_schedule';
      responseLead = (await updateLeadById(lead.id, {
        status: leadStatus,
        appointmentId: appointment.id,
        lifecycle: pushLifecycleEvent(lead, leadStatus, 'Test drive scheduling requested')
      })) || lead;
    }

    let followUp = null;
    if (lead.consentFollowUp) {
      followUp = await queueFollowUp(lead, reply);
    }

    return res.json({
      assistantReply: reply,
      lead: responseLead,
      followUp,
      appointment
    });
  });

  app.post('/admin/knowledge/snapshot', adminAuthGuard, (req, res) => {
    const updated = updateKnowledgeBaseFromSnapshot(req.body || {});
    res.json({ updated });
  });

  app.get('/admin/leads', adminAuthGuard, async (_req, res) => {
    res.json({ leads: await listLeads() });
  });

  app.get('/admin/followups', adminAuthGuard, async (_req, res) => {
    res.json({ followups: await listFollowUps() });
  });

  app.get('/admin/appointments', adminAuthGuard, async (_req, res) => {
    res.json({ appointments: await listAppointments() });
  });

  app.get('/admin/summary', async (_req, res) => {
    const [leads, appointments, followups] = await Promise.all([
      listLeads(),
      listAppointments(),
      listFollowUps()
    ]);

    return res.json({
      leads: summarizeLeads(leads),
      appointments: {
        total: appointments.length,
        confirmed: appointments.filter((item) => item.status === 'confirmed').length,
        pending: appointments.filter((item) => item.status !== 'confirmed').length
      },
      followups: {
        total: followups.length,
        queued: followups.filter((item) => item.status === 'queued').length,
        sent: followups.filter((item) => item.status === 'sent').length
      }
    });
  });

  app.post('/admin/test-drives/schedule', adminAuthGuard, async (req, res) => {
    const { leadId } = req.body;
    if (!leadId) {
      return res.status(400).json({ error: 'leadId is required' });
    }

    const leads = await listLeads();
    const lead = leads.find((item) => item.id === leadId);
    if (!lead) {
      return res.status(404).json({ error: 'lead not found' });
    }

    const appointment = await scheduleTestDrive(lead);
    const leadStatus = appointment.status === 'scheduled' ? 'scheduled' : 'pending_schedule';

    const updatedLead = await updateLeadById(lead.id, {
      status: leadStatus,
      appointmentId: appointment.id,
      lifecycle: pushLifecycleEvent(lead, leadStatus, 'Scheduled via admin endpoint')
    });

    return res.json({ appointment, lead: updatedLead });
  });

  app.post('/admin/test-drives/:appointmentId/confirm', adminAuthGuard, async (req, res) => {
    const { appointmentId } = req.params;
    const { leadId } = req.body;

    const appointment = await updateAppointmentById(appointmentId, {
      status: 'confirmed',
      confirmedAt: new Date().toISOString()
    });

    if (!appointment) {
      return res.status(404).json({ error: 'appointment not found' });
    }

    let lead = null;
    if (leadId) {
      const current = (await listLeads()).find((item) => item.id === leadId);
      if (current) {
        lead = await updateLeadById(leadId, {
          status: 'contacted',
          lifecycle: pushLifecycleEvent(current, 'contacted', 'Appointment confirmed by staff')
        });
      }
    }

    return res.json({ appointment, lead });
  });

  app.post('/admin/leads/:leadId/callback-window', adminAuthGuard, async (req, res) => {
    const { leadId } = req.params;
    const { label, startHour, endHour } = req.body;

    const validation = validateCallbackWindow({ label, startHour, endHour });
    if (!validation.valid) {
      return res.status(400).json({ error: validation.errors.join(', ') });
    }

    const current = (await listLeads()).find((item) => item.id === leadId);
    if (!current) {
      return res.status(404).json({ error: 'lead not found' });
    }

    const callbackWindow = {
      label,
      startHour: Number(startHour),
      endHour: Number(endHour)
    };

    const lead = await updateLeadById(leadId, {
      callbackWindow,
      lifecycle: pushLifecycleEvent(current, current.status, `Callback window updated to ${label}`)
    });

    return res.json({ lead });
  });

  app.post('/admin/run-followups', adminAuthGuard, async (_req, res) => {
    const result = await runMorningDispatch();
    res.json(result);
  });

  app.use(createNotFoundHandler());
  app.use(createErrorHandler());

  return app;
};

const startServer = () => {
  const app = createApp();
  const server = app.listen(config.port, (error) => {
    if (error) {
      console.error(`Unable to start server: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    const schedule = startFollowUpScheduler();
    console.log(`Server running on port ${config.port}`);
    console.log(`Morning follow-up schedule: ${schedule} (${config.dealershipTimezone})`);
  });

  registerGracefulShutdown({ server });

  return { app, server };
};

module.exports = { createApp, startServer };
