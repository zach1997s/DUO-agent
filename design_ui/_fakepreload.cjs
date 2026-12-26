const { contextBridge } = require('electron');
const messages = [
  { id: 'm1', roomId: 'r1', sender: 'user', text: '@codex 用一句话说什么是多线程', ts: Date.now() - 60000 },
  { id: 'm2', roomId: 'r1', sender: 'member', memberId: 'codex', text: '多线程就是一个程序里同时跑几条执行流，共享同一块内存，靠调度切换来“同时”做事。', ts: Date.now() - 56000, turnId: 'aaaaaaaa-1111-2222-3333-444444444444', status: 'done', durationMs: 4300 },
  { id: 'm3', roomId: 'r1', sender: 'member', memberId: 'dsh', text: '多线程指同一个进程里并发执行多个线程；它们共享地址空间，但每条线程有自己的栈和寄存器上下文。\n补充要点：① 并发不等于并行 ② 共享内存要加同步 ③ 上下文切换有开销', ts: Date.now() - 50000, turnId: 'bbbbbbbb-1111-2222-3333-444444444444', status: 'done', durationMs: 10200, artifacts: [{ path: 'D:/x/notes.md', size: 2100, mtimeMs: 1 }] },
  { id: 'm4', roomId: 'r1', sender: 'member', memberId: 'coordinator', text: '【协调者汇总】\n两位都同意“同一进程内并发执行的多条执行流”。codex 讲得通俗；dsh 补充了共享内存/同步/切换开销三点，并提醒了并发≠并行。', ts: Date.now() - 40000, turnId: 'cccccccc-1111-2222-3333-444444444444', status: 'done', durationMs: 5200 },
];
contextBridge.exposeInMainWorld('desk', {
  init: async () => ({
    rooms: [{ id: 'r1', name: '默认房间', createdAt: 1 }, { id: 'r2', name: '聊天 agent', createdAt: 2 }],
    members: [
      { id: 'dsh', name: 'dsh', engine: 'dsh', enabled: true },
      { id: 'codex', name: 'codex', engine: 'codex', enabled: true },
      { id: 'doubao', name: '豆包', engine: 'doubao', enabled: true },
      { id: 'workbuddy', name: 'WorkBuddy', engine: 'workbuddy', enabled: true },
    ],
    messages,
    deliveries: [{ turnId: 't1', memberId: 'workbuddy', messageId: 'x', status: 'running', text: '正在读取资料…', tool: 'search' }],
    selfcheck: [],
    version: '0.8.0',
  }),
  send: async () => ({ ok: true }), plan: async () => ({ ok: false, error: 'preview' }), cancelPlan: async () => ({ ok: true }),
  dispatchPlan: async () => ({ ok: true }), cancel: async () => ({ ok: true }), resetSession: async () => ({ ok: true }),
  createRoom: async () => ({ id: 'r3', name: 'x', createdAt: 3 }), getLog: async () => ({ ok: true, text: '' }), openArtifact: async () => ({ ok: true }),
  onMessage: () => () => {}, onDelivery: () => () => {}, onEvent: () => () => {}, onRoom: () => () => {},
});
