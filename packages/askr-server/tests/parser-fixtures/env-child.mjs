// A child that tells whether it can see a secret of its parent's environment.
process.stdin.resume();
process.stdin.on('end', () => {
  // macOS adds __CF_USER_TEXT_ENCODING to every process itself: not the parent's.
  const keys = Object.keys(process.env).filter((key) => key !== 'PATH' && !key.startsWith('__CF_'));
  const error = process.env.PATH !== undefined && keys.length === 0 ? 'clean' : 'leaked';
  process.stdout.write(`${JSON.stringify({ ok: false, oomAdjusted: false, error })}\n`);
});
