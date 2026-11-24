// A child that grows its memory without end.
const hoard = [];
process.stdin.resume();
setInterval(() => hoard.push(Buffer.alloc(32 * 1024 * 1024, 1)), 20);
