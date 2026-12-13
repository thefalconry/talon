import type { RouteHost } from "./host.js";
import type { BridgeRoutes } from "./table.js";

// Always 200: ok/error is an application result the client renders.
export function whatsAppRoutes(
  host: RouteHost,
): Pick<
  BridgeRoutes,
  | "GET /whatsapp"
  | "POST /whatsapp/pair"
  | "POST /whatsapp/pair/finish"
  | "POST /whatsapp/pair/cancel"
> {
  const { json, handlers: h } = host;
  return {
    "GET /whatsapp": ({ res }) => json(res, 200, h.whatsAppStatus()),
    "POST /whatsapp/pair": async ({ res }) => {
      const reply = await h.startWhatsAppPairing();
      res.setHeader("Cache-Control", "no-store");
      json(res, 200, reply);
    },
    "POST /whatsapp/pair/finish": async ({ res }) =>
      json(res, 200, await h.finishWhatsAppPairing()),
    "POST /whatsapp/pair/cancel": ({ res }) =>
      json(res, 200, h.cancelWhatsAppPairing()),
  };
}
