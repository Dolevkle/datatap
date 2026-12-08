import { smoke } from "./smoke.ts";

export default {
  fetch: async (request: Request) => {
    const { lines, failed } = await smoke(new URL(request.url).searchParams.get("api") ?? "");

    return new Response(`${lines.join("\n")}\n`, { status: failed ? 500 : 200 });
  },
};
