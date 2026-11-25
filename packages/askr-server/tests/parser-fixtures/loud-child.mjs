// A child that writes far more than any answer may be.
process.stdin.resume();
process.stdin.on('end', () => {
  const chunk = 'x'.repeat(1024 * 1024);
  const write = (left) => {
    if (left === 0) {
      process.stdout.end('\n');
      return;
    }
    process.stdout.write(chunk, () => write(left - 1));
  };
  write(50);
});
