// A child that holds its slot for a while, then answers an empty file.
const [, , , , delay = '300'] = process.argv;
process.stdin.resume();
process.stdin.on('end', () => {
  setTimeout(() => {
    process.stdout.write(
      `${JSON.stringify({ ok: true, oomAdjusted: true, result: { units: [], images: [] } })}\n`,
    );
  }, Number(delay));
});
