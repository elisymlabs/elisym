// A child that answers something other than the agreed line.
process.stdin.resume();
process.stdin.on('end', () => process.stdout.write('{"ok": true, "result": "<script>"}\n'));
