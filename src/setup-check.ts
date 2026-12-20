// Device-authenticated and read-only. In particular this mustn't start a second connector,
// restart the login service, open a browser, or echo arbitrary content from the server.
import { cmd } from "./ui.ts";

type Result = { ok: boolean; line: string };
const problem = (line: string): Result => ({ ok: false, line });
const retry = () => `Then run ${cmd("10and2 check")} again.`;

export async function checkReply(origin: string, secret: string, ask: typeof fetch = fetch): Promise<Result> {
  try {
    const res = await ask(`${origin}/connector/check`, {
      method: "POST", headers: { authorization: `Bearer ${secret}` }, redirect: "error", signal: AbortSignal.timeout(6_000),
    });
    // A proxy or a captive portal can also send 401 or 403. Only the cloud's own response
    // justifies telling someone to disconnect this computer and start again.
    const body: any = await res.json().catch(() => null);
    if (res.status === 401 && body?.code === "sign_in") return problem(`This computer’s approval has expired or been removed. Run ${cmd("10and2 revoke")}, then ${cmd("10and2 setup")} with the account on your phone.`);
    if (res.status === 403 && body?.code === "forbidden") return problem(`This account can’t check real threads here. Run ${cmd("10and2 whoami")} and check the account on your phone.`);
    if (res.status === 404) return problem("This server doesn’t support the setup check yet. Open a thread in Inbox on your phone to check it.");
    if (res.status !== 200 || body?.error !== undefined) return problem("10 & 2 couldn’t check this computer. Try again in a minute.");
    if (!body || typeof body.machine !== "string" || !/^[\w-]{1,64}$/.test(body.machine)) return problem("Couldn’t verify this computer. Check your connection and try again.");
    const machine = body.machine;
    switch (body.setup) {
      case "online": return problem(`${machine} is online. Open a thread in Inbox on your phone to check its reply, or update the connector to check here.`);
      case "read": return { ok: true, line: `10 & 2 read one reply on ${machine}. Open Inbox on your phone to see your threads.` };
      case "registered": return problem(`${machine} is approved. Finish setup in the terminal. If you skipped starting at login, start ${cmd("10and2 run")} in another terminal.`);
      case "offline": return problem(`${machine} is paired but offline. Finish setup and run ${cmd("10and2 status")}. If it’s stopped, start it with ${cmd("10and2 run")}.`);
      case "agent_offline": return problem(`${machine} is online. Open your coding app and check which agents are on with ${cmd("10and2 status")}. ${retry()}`);
      case "limited": return problem(`Only selected folders or agents are available on ${machine}. Run ${cmd("10and2 status")} and open a thread in an allowed project. ${retry()}`);
      case "no_projects": return problem(`No projects are visible on ${machine}. Open a project in a selected coding app. Check folder access with ${cmd("10and2 status")}.`);
      case "no_threads": return problem(`No open threads on ${machine}. Open a thread with a reply in a selected coding app. ${retry()}`);
      case "empty": return problem(`Found a thread on ${machine} with no finished reply. Wait for a reply. ${retry()}`);
      case "failed": return problem(`Found a thread on ${machine}, but couldn’t read its reply. Check the coding app and folder access with ${cmd("10and2 status")}. ${retry()}`);
      case "updating": case "visible": case "checking": return problem(`Still checking ${machine}. Wait a moment. ${retry()}`);
      default: return problem("Couldn’t verify a reply. Open a thread in Inbox on your phone to check it.");
    }
  } catch {
    return problem("Couldn’t reach 10 & 2. Check your connection and try again.");
  }
}
