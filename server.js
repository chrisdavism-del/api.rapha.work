import express from "express";
import cors from "cors";
import pkg from "pg";

const { Pool } = pkg;
const app = express();

app.use(cors()); // if you want to restrict, pass { origin: "https://www.rapha.work" }
app.use(express.json({ limit: "2mb" }));

// ----- DB (optional but recommended) -----
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  : null;

// Create table if it doesn't exist (safe to run every boot)
async function ensureTable() {
  if (!pool) return;
  await pool.query(`
    create table if not exists evi_sessions (
      id bigserial primary key,
      chat_id text unique not null,
      chat_group_id text,
      request_id text,
      started_at timestamptz default now(),
      ended_at timestamptz,
      user_top_expressions jsonb,
      assistant_top_expressions jsonb,
      transcript jsonb,
      labels jsonb
    );
  `);
}
ensureTable().catch(console.error);

// ----- Health check -----
app.get("/healthz", (_req, res) => res.status(200).send("ok"));

// ----- Hume webhook (secure via token in query) -----
app.post("/webhooks/hume", async (req, res) => {
  const token = req.query.token;
  if (!token || token !== process.env.HUME_WEBHOOK_TOKEN) {
    return res.sendStatus(401);
  }

  const evt = req.body || {};
  // Quick log to verify it's arriving
  console.log("Hume event:", evt.type, {
    chat_id: evt.chat_id,
    chat_group_id: evt.chat_group_id,
    request_id: evt.request_id
  });

  try {
    if (pool) {
      if (evt.type === "chat.started") {
        await pool.query(
          `insert into evi_sessions (chat_id, chat_group_id, request_id)
           values ($1,$2,$3)
           on conflict (chat_id) do nothing`,
          [evt.chat_id, evt.chat_group_id, evt.request_id]
        );
      }

      if (evt.type === "message.analysis.completed") {
        // Example: store aggregates if present
        const u = evt.metrics?.user_top_expressions ?? {};
        const a = evt.metrics?.assistant_top_expressions ?? {};
        await pool.query(
          `update evi_sessions
             set user_top_expressions = coalesce(user_top_expressions,'{}'::jsonb) || $2::jsonb,
                 assistant_top_expressions = coalesce(assistant_top_expressions,'{}'::jsonb) || $3::jsonb
           where chat_id = $1`,
          [evt.chat_id, JSON.stringify(u), JSON.stringify(a)]
        );
      }

      if (evt.type === "chat.completed") {
        await pool.query(
          `update evi_sessions set ended_at = now() where chat_id = $1`,
          [evt.chat_id]
        );
      }
    }

    // Always respond fast
    res.sendStatus(204);
  } catch (e) {
    console.error("Webhook handler error:", e);
    res.sendStatus(500);
  }
});

// ----- Simple read endpoint for debugging -----
app.get("/sessions/:chat_id", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "DB not configured" });
  const { rows } = await pool.query(`select * from evi_sessions where chat_id = $1`, [req.params.chat_id]);
  res.json(rows[0] || null);
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`API listening on :${port}`));