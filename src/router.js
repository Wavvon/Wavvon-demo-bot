/**
 * Joins feature modules into one dispatcher. A feature is a plain object:
 *
 *   commands    slash commands it registers ({ name, description, args?, privileged? })
 *   slash       { [command]: (invocation, ctx) => AppResponse }
 *   components  { [prefix]: (interaction, rest, ctx) => ComponentResponse }
 *               for buttons whose custom_id is "<prefix>:<rest>"
 *   events      { [event]: { capability?, handle: (hubEvent, ctx) => void } }
 *               hub-wide events, subscribed to only where the hub advertises
 *               the capability; several features may handle one event
 *   routes      { [path]: (request, { config, hubs }) => Response }
 *               HTTP endpoints of the bot's own; `hubs` is every hub's ctx
 *   games       { [game]: (message, session, ctx) => void }
 *               what a mini-app frame sends while its channel's session
 *               (src/mini-app.js) is that game; message is
 *               { from, channel_id, data } with `data` the parsed payload
 *
 * ctx is the hub the dispatch came from: { hubUrl, client, store, miniApp }.
 */
export function createRouter(features) {
  const slash = new Map();
  const components = new Map();
  const commands = [];
  const events = new Map();
  const games = new Map();
  const routes = new Map([["/hook", null], ["/health", null]]);
  for (const feature of features) {
    for (const [path, handler] of Object.entries(feature.routes ?? {})) {
      if (routes.has(path)) throw new Error(`route ${path} is taken`);
      routes.set(path, handler);
    }
    for (const command of feature.commands ?? []) {
      if (slash.has(command.name)) throw new Error(`/${command.name} is registered twice`);
      const handler = feature.slash?.[command.name];
      if (!handler) throw new Error(`/${command.name} has no handler`);
      slash.set(command.name, handler);
      commands.push(command);
    }
    for (const [prefix, handler] of Object.entries(feature.components ?? {})) {
      if (components.has(prefix)) throw new Error(`component prefix "${prefix}" is registered twice`);
      components.set(prefix, handler);
    }
    for (const [game, handler] of Object.entries(feature.games ?? {})) {
      if (games.has(game)) throw new Error(`game "${game}" is handled twice`);
      games.set(game, handler);
    }
    for (const [event, spec] of Object.entries(feature.events ?? {})) {
      events.set(event, [...(events.get(event) ?? []), spec]);
    }
  }
  return {
    commands,
    route: (path) => routes.get(path) ?? undefined,
    /** What this hub can serve, for PUT /me/app/subscriptions. */
    async subscriptions(client) {
      const out = [];
      for (const [event, specs] of events) {
        for (const spec of specs) {
          if (!spec.capability || (await client.hasCapability(spec.capability))) {
            out.push({ event });
            break;
          }
        }
      }
      return out;
    },
    onEvent(event, ctx) {
      return Promise.all((events.get(event.event) ?? []).map((spec) => spec.handle(event, ctx)));
    },
    /** A frame's mini_app_message. `from_pubkey` is the hub's word for who sent it. */
    onMiniAppMessage(event, ctx) {
      if (!event.from_pubkey) return;
      let data;
      try {
        data = JSON.parse(event.payload);
      } catch {
        return;
      }
      if (!data || typeof data !== "object") return;
      const message = { from: event.from_pubkey, channel_id: event.channel_id, data };
      const session = ctx.miniApp.get(event.channel_id);
      if (!session) return ctx.miniApp.send(event.channel_id, message.from, { t: "ended" });
      return games.get(session.game)?.(message, session, ctx);
    },
    onSlashCommand(inv, ctx) {
      const handler = slash.get(inv.command);
      if (!handler) return { reply: { body: `I don't know /${inv.command}.` }, ephemeral: true };
      return handler(inv, ctx);
    },
    onComponent(inv, ctx) {
      const colon = inv.custom_id.indexOf(":");
      const prefix = colon < 0 ? inv.custom_id : inv.custom_id.slice(0, colon);
      const handler = components.get(prefix);
      if (!handler) return { ephemeral_reply: { body: "That button no longer does anything." } };
      return handler(inv, colon < 0 ? "" : inv.custom_id.slice(colon + 1), ctx);
    },
  };
}
