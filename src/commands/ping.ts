import type { CommandDefinition } from 'sparkcord';
import { pingMessage, resolveLocale } from '../i18n.js';

/** Sparkcord-shaped definition: slash metadata plus a `run(ctx)` handler. */
const ping: CommandDefinition = {
  name: 'ping',
  description: 'Pong with gateway latency and process uptime.',
  kind: 'slash',
  run(context) {
    const raw = context.raw as {
      client?: { ws?: { ping?: number } };
      locale?: string;
      guildLocale?: string;
    } | undefined;
    const latency = Math.max(0, Math.round(raw?.client?.ws?.ping ?? 0));
    const locale = resolveLocale(raw?.locale, raw?.guildLocale);
    return context.reply(pingMessage(locale, {
      latencyMs: latency,
      uptimeSeconds: process.uptime(),
    }));
  },
};

export default ping;
