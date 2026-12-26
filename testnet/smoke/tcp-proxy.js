// Plain TCP forwarder for scripts/beacon-failure.sh: listen on :5052, forward to l1-bn:5052.
// Stopping its container is "the beacon provider is down" for op-node while L1 itself keeps going.
const net = require("net");
const [host, port] = (process.argv[2] || "l1-bn:5052").split(":");
net.createServer((c) => {
  const u = net.connect(Number(port), host);
  c.pipe(u).pipe(c);
  const end = () => { c.destroy(); u.destroy(); };
  c.on("error", end); u.on("error", end);
}).listen(5052, () => console.log(`forwarding :5052 -> ${host}:${port}`));
