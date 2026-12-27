// Sentry setup. Import this before anything else (package.json does it with `node --import`).
//
// The Google Gen AI client is wrapped by hand in agent.js (Sentry.instrumentGoogleGenAIClient),
// so the automatic Google_GenAI integration is switched off here: with both on, every model
// call would be recorded twice.
import * as Sentry from "@sentry/node";

export const SENTRY_ENABLED = Boolean(process.env.SENTRY_DSN);

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  enabled: SENTRY_ENABLED,
  environment: process.env.GITHUB_ACTIONS ? "github-actions" : "local",
  release: process.env.GITHUB_SHA ? `job-scout@${process.env.GITHUB_SHA.slice(0, 7)}` : undefined,
  tracesSampleRate: 1.0,
  // Prompts and model output are recorded on the spans on purpose: the write-up is about reading them.
  dataCollection: { genAI: { inputs: true, outputs: true } },
  integrations: (defaults) => defaults.filter((i) => i.name !== "Google_GenAI"),
  sendDefaultPii: false,
});
