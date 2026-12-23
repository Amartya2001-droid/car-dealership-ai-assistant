export async function answerQuestion(message, env, inventory, cfg) {
  const budget = message.match(/under\s*\$?([\d,]+)(k)?/i);
  const max = budget
    ? Number(budget[1].replaceAll(",", "")) * (budget[2] ? 1000 : 1)
    : Infinity;
  const fuel = /\b(hybrid|electric|diesel)\b/i.exec(message)?.[1];
  const type = /\b(suv|sedan|truck|coupe|hatchback)\b/i.exec(message)?.[1];
  const matches = inventory
    .filter(
      (v) =>
        v.price <= max &&
        (!fuel || v.fuelType.toLowerCase().includes(fuel.toLowerCase())) &&
        (!type || v.bodyType.toLowerCase() === type.toLowerCase()),
    )
    .slice(0, 3);
  let reply;
  if (/hours|open|close/i.test(message))
    reply = `Our sales hours are ${cfg.hours}. ${cfg.address ? `Find us at ${cfg.address}.` : ""}`;
  else if (/test drive|book|appointment/i.test(message))
    reply =
      "Choose a vehicle and select “Request a test drive” to send your preferred time. Your appointment is only booked once our staff confirms it.";
  else if (/trade[\s-]?in|trade (?:my|in)|my (?:current|old) (?:car|vehicle)/i.test(message))
    reply =
      "You can add your current vehicle's year, make, model, mileage and condition when you send an inquiry or test-drive request. Our team reviews trade-ins in person; any value must be confirmed by a dealership appraiser.";
  else if (/finance|loan|apr|payment/i.test(message))
    reply =
      "Vehicle prices are shown in " +
      cfg.currency +
      ". Use the payment estimator on a vehicle’s details to explore your own rate and term. A dealership representative must confirm financing eligibility, rates, taxes, and fees.";
  else
    reply = matches.length
      ? `Here are ${matches.length} available matches: ${matches.map((v) => `${v.year} ${v.make} ${v.model} (${new Intl.NumberFormat("en-CA", { style: "currency", currency: cfg.currency }).format(v.price)})`).join("; ")}. Open a vehicle to see details or request a test drive.`
      : "I could not find an available vehicle matching those preferences. Try another budget or vehicle type, or send an inquiry to our team.";
  // Keep the response grounded in server inventory and policy. Live model
  // output is disabled until structured, validated intent-only inference
  // is available; user text is never forwarded to an external model here.
  const mode = env.OPENAI_API_KEY ? "guided_fallback" : "guided";

  return { reply, mode, vehicles: matches.map((v) => v.id) };
}
