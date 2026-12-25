const crypto = require("crypto");
const { saveLicense, saveOrder, getLicenseByEmail, deactivateLicense } = require("../../lib/supabase");
const { sendLicenseEmail } = require("../../lib/email");
const { genKey } = require("../../lib/helpers");

const PLANS = {
  demo:          { days: 1,  paise: 5782   },   // ₹57.82 — 1 din
  monthly:       { days: 30, paise: 117882 },   // ₹1178.82 — 30 din
  shipping_only: { days: 30, paise: 29900  },   // ₹299 — purana, legacy
  pro:           { days: 30, paise: 49900  },   // ₹499 — purana, legacy
  allinone:      { days: 30, paise: 34900  },   // ₹349 GST included — All-in-One launch offer (30 din)
};

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).end();

  const sig = req.headers["x-razorpay-signature"];
  const body = JSON.stringify(req.body);
  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(body).digest("hex");
  if (sig !== expected) {
    console.error("Invalid webhook signature");
    return res.status(400).json({ error: "Invalid signature" });
  }

  const event = req.body.event;
  if (event !== "payment.captured") return res.json({ ok: true, skipped: event });

  const payment = req.body.payload.payment.entity;
  // 25 Dec: eBook bundle (kiwtech.in/ebook) is delivered by ds-api — never make a tool license for it
  if ((payment.notes || {}).product === "ebook") return res.json({ ok: true, skipped: "ebook" });
  const { plan, email: notesEmail, name, state } = payment.notes || {};

  // ✅ FIX: Email multiple sources se try karo
  // 1. notes.email (extension se set hota hai)
  // 2. payment.email (Razorpay Payment Link prefill se)
  // 3. customer contact
  const email = (
    notesEmail ||
    payment.email ||
    payment.contact ||
    ""
  ).toLowerCase().trim();

  if (!email || !email.includes("@")) {
    console.error("Missing email — notes:", payment.notes, "payment.email:", payment.email);
    return res.status(400).json({ error: "Missing email" });
  }

  // ── SHIPPING CREDITS PLAN ─────────────────────────────────
  const CREDIT_PLANS = {
    shipping_50:        { credits: 50,   paise: 5000  },
    shipping_150:       { credits: 150,  paise: 12000 },
    shipping_300:       { credits: 300,  paise: 22000 },
    shipping_unlimited: { credits: 9999, paise: 29900 },
  };

  const detectCreditPlan = (amount) => {
    if (amount === 5000)  return CREDIT_PLANS.shipping_50;
    if (amount === 12000) return CREDIT_PLANS.shipping_150;
    if (amount === 22000) return CREDIT_PLANS.shipping_300;
    if (amount === 29900) return CREDIT_PLANS.shipping_unlimited;
    if (amount === 22000) return CREDIT_PLANS.shipping_300;
    if (amount === 49000) return CREDIT_PLANS.shipping_700;
    return null;
  };

  // Agar notes mein license plan aaya hai (shipping_only / pro / monthly / demo)
  // toh credits wale raste pe mat jao — warna ₹299 aur ₹499 dono collide karte hain.
  const creditPlan = PLANS[plan] ? null : (CREDIT_PLANS[plan] || detectCreditPlan(payment.amount));

  if (creditPlan) {
    try {
      const { createClient } = require("@supabase/supabase-js");
      const shipUrl = process.env.SHIPPING_SUPABASE_URL || process.env.SUPABASE_URL;
      const shipKey = process.env.SHIPPING_SUPABASE_KEY || process.env.SUPABASE_SERVICE_KEY;
      const supabase = createClient(shipUrl, shipKey);

      const { data: existing } = await supabase
        .from("shipping_credits")
        .select("credits")
        .eq("email", email)
        .single();

      const currentCredits = existing?.credits || 0;
      const newCredits = currentCredits + creditPlan.credits;

      if (existing) {
        await supabase.from("shipping_credits")
          .update({ credits: newCredits, updated_at: new Date().toISOString() })
          .eq("email", email);
      } else {
        await supabase.from("shipping_credits")
          .insert({ email, credits: newCredits });
      }

      console.log("Shipping credits added:", creditPlan.credits, "for", email, "total:", newCredits);
      return res.json({ ok: true, type: "shipping_credits", credits: newCredits });
    } catch(e) {
      console.error("Credits error:", e);
      return res.status(500).json({ error: e.message });
    }
  }

  if (!plan) {
    console.error("Missing plan in notes:", payment.notes);
    return res.status(400).json({ error: "Missing plan" });
  }

  // Plan config
  let resolvedPlan = plan;
  let planCfg = PLANS[plan];
  if (!planCfg) {
    // Amount se guess — pehle yahan ₹499 wala payment "demo" (1 din) ban jata tha
    const amt = payment.amount;
    // ₹349 GST included. Band rakha hai taaki GST alag lagne wale
    // purane links (₹411.82) bhi isi plan pe aayein.
    if (amt >= 100000)                      resolvedPlan = "monthly";
    else if (amt >= 49000)                  resolvedPlan = "pro";       // ₹499+
    else if (amt >= 30000 && amt <= 45000)  resolvedPlan = "allinone";  // ₹349 ya ₹411.82
    else if (amt >= 29000)                  resolvedPlan = "shipping_only";
    else                                    resolvedPlan = "demo";
    planCfg = PLANS[resolvedPlan];
  }

  // Amount check — 10% tolerance
  if (payment.amount < planCfg.paise * 0.9) {
    console.error(`Amount too low: ${payment.amount} for ${resolvedPlan}`);
    return res.status(400).json({ error: "Amount too low" });
  }

  try {
    const key = genKey();
    const days = planCfg.days;
    const expiry = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

    try {
      const oldLic = await getLicenseByEmail(email);
      if (oldLic && oldLic.key) {
        await deactivateLicense(oldLic.key);
        console.log("Old license deactivated:", oldLic.key, "for", email);
      }
    } catch(e) {
      console.log("No old license found or deactivate failed:", e.message);
    }

    await saveLicense({ key, email, name: name || "Customer", plan: resolvedPlan, expiry });
    await saveOrder({
      paymentId: payment.id,
      orderId: payment.order_id,
      email, name: name || "Customer", plan: resolvedPlan,
      amount: payment.amount
    });
    await sendLicenseEmail({
      email, name: name || "Customer", key, plan: resolvedPlan, expiry,
      amount: payment.amount, state: state || "07"
    });

    console.log("License sent:", key, "to", email, "plan:", resolvedPlan, "expiry:", expiry);
    res.json({ ok: true });
  } catch (e) {
    console.error("Webhook error:", e);
    res.status(500).json({ error: e.message });
  }
};
