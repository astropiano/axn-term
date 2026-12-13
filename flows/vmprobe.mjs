const { RamphastosSession } = await import("ramphastos-client");
const [, , hubUrl, tok, sid] = process.argv;
const session = await RamphastosSession.connect(hubUrl, { auth: tok, role: "viewer", sessionId: sid, webSocketOnly: true });
const deadline = Date.now() + 8000;
while (Date.now() < deadline) {
  const vm = session.vm() ?? {};
  console.log("vm:", JSON.stringify(vm).slice(0, 300));
  if ((vm.ptys ?? []).length) break;
  await new Promise(r => setTimeout(r, 500));
}
await session.disconnect().catch(() => {});
process.exit(0);
