// 假 CLI：给 runner 测试用（行为按 argv[2] 模式）
// 输出 dsh 风格 JSON 行，附一行非 JSON 用来测 raw 兜底
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const mode = process.argv[2] || 'ok';
  if (mode === 'ok') {
    console.log(JSON.stringify({ type: 'session', sessionId: 'session-fake-1' }));
    console.log('not-json-line');
    console.log(JSON.stringify({ type: 'text', text: 'echo:' + input.trim() }));
    console.log(JSON.stringify({ type: 'final', sessionId: 'session-fake-1', text: 'echo:' + input.trim() }));
    process.exit(0);
  }
  if (mode === 'fail') {
    console.error('boom: something bad');
    process.exit(3);
  }
  if (mode === 'slow') {
    console.log(JSON.stringify({ type: 'session', sessionId: 'session-fake-2' }));
    console.log(JSON.stringify({ type: 'text', text: 'working' }));
    setInterval(() => {}, 1000); // 一直不退出，等被杀
    return;
  }
  console.log(JSON.stringify({ type: 'text', text: 'unknown mode ' + mode }));
  process.exit(0);
});
