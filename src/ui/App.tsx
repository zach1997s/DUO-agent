import { useEffect, useMemo, useRef, useState } from 'react';

type Member = { id: string; name: string; engine: string; enabled: boolean };
type Room = { id: string; name: string; createdAt: number };
type Artifact = { path: string; size: number; mtimeMs: number };
type Message = {
  id: string;
  roomId: string;
  sender: 'user' | 'member';
  memberId?: string;
  text: string;
  ts: number;
  targets?: string[];
  turnId?: string;
  status?: string;
  durationMs?: number;
  artifacts?: Artifact[];
};
type Delivery = {
  turnId: string;
  memberId: string;
  messageId: string;
  status: string;
  text: string;
  tool?: string | null;
  done?: boolean;
};
type SelfCheck = { id: string; name: string; engine: string; ok: boolean; messages: string[] };
type PlanAssignment = { member: string; task: string };
type Plan = { summary: string; assignments: PlanAssignment[] };

const COLORS = ['#0e7490', '#6d28d9', '#b45309', '#1d4ed8', '#be185d'];
const AVA: Record<string, string> = { dsh: 'ds', codex: 'cx', doubao: 'db', workbuddy: 'wb', coordinator: '◆' };
const baseName = (p: string) => p.split(/[\\/]/).pop() || p;
const fmtSize = (n: number) => (n < 1024 ? `${n}B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1024 / 1024).toFixed(1)}MB`);
const pad2 = (n: number) => String(n).padStart(2, '0');
const stLabel = (s?: string) =>
  s === 'done' ? '完成' : s === 'cancelled' ? '已取消' : s === 'failed' ? '失败' : s === 'interrupted' ? '已中断' : '';
const stClass = (s?: string) => (s === 'done' ? 'ok' : s === 'failed' ? 'fail' : s === 'cancelled' || s === 'interrupted' ? 'warn' : '');

export default function App() {
  const [members, setMembers] = useState<Member[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [active, setActive] = useState<Record<string, Delivery>>({});
  const [tab, setTab] = useState<string>('all');
  const [draft, setDraft] = useState('');
  const [err, setErr] = useState('');
  const [roomId, setRoomId] = useState('');
  const [newRoom, setNewRoom] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [logView, setLogView] = useState<{ title: string; text: string } | null>(null);
  const [selfcheck, setSelfcheck] = useState<SelfCheck[]>([]);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [version, setVersion] = useState('');
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const offs: (() => void)[] = [];
    (window as any).desk.init().then((s: any) => {
      setMembers(s.members);
      setMessages(s.messages);
      setRooms(s.rooms || []);
      if (s.rooms && s.rooms[0]) setRoomId(s.rooms[0].id);
      setSelfcheck(s.selfcheck || []);
      if (s.version) setVersion(s.version);
      const map: Record<string, Delivery> = {};
      (s.deliveries || []).forEach((d: Delivery) => (map[d.turnId] = d));
      setActive(map);
    });
    offs.push(
      (window as any).desk.onMessage((m: Message) => {
        setMessages((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
      }),
    );
    offs.push(
      (window as any).desk.onDelivery((d: Delivery) => {
        setActive((prev) => {
          const next = { ...prev };
          if (d.done || d.status === 'done' || d.status === 'failed' || d.status === 'cancelled') delete next[d.turnId];
          else next[d.turnId] = { ...prev[d.turnId], ...d };
          return next;
        });
      }),
    );
    offs.push(
      (window as any).desk.onEvent((e: any) => {
        setActive((prev) => {
          const cur = prev[e.turnId];
          if (!cur) return prev;
          const next = { ...cur };
          if (e.ev.kind === 'text' && !e.ev.partial) next.text = e.ev.text;
          if (e.ev.kind === 'tool_start') next.tool = e.ev.name;
          return { ...prev, [e.turnId]: next };
        });
      }),
    );
    offs.push(
      (window as any).desk.onRoom((r: Room) => {
        setRooms((prev) => (prev.some((x) => x.id === r.id) ? prev : [...prev, r]));
      }),
    );
    return () => offs.forEach((f) => f());
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, active, roomId, tab]);

  const nameOf = (id?: string) => (id === 'coordinator' ? '协调者' : members.find((m) => m.id === id)?.name || id || '');
  const colorOf = (id?: string) => (id === 'coordinator' ? '#1f2937' : COLORS[Math.max(0, members.findIndex((m) => m.id === id)) % COLORS.length]);
  const avaOf = (id?: string) => (id && AVA[id]) || (id || '').slice(0, 2);

  const shown = useMemo(
    () =>
      messages.filter((m) => {
        if (m.roomId !== roomId) return false;
        if (tab === 'all') return true;
        return m.sender === 'member' ? m.memberId === tab : (m.targets || []).includes(tab);
      }),
    [messages, tab, roomId],
  );

  const suggestion = useMemo(() => {
    const mm = /@([A-Za-z0-9_\u4e00-\u9fa5-]*)$/.exec(draft);
    if (!mm) return null;
    const q = mm[1].toLowerCase();
    const list = members.filter((x) => x.enabled && (x.id.toLowerCase().includes(q) || x.name.toLowerCase().includes(q)));
    return { mm, list };
  }, [draft, members]);

  function pick(id: string) {
    if (!suggestion) return;
    setDraft(draft.slice(0, suggestion.mm.index) + '@' + id + ' ');
  }

  async function send() {
    let text = draft.trim();
    if (!text) return;
    if (tab !== 'all' && !text.includes('@')) text = `@${tab} ${text}`;
    const r = await (window as any).desk.send({ roomId, text });
    if (!r.ok) setErr(r.error || '发送失败');
    else {
      setErr('');
      setDraft('');
    }
  }

  async function createRoom() {
    const name = newRoom.trim();
    if (!name) return;
    const r: Room = await (window as any).desk.createRoom({ name });
    setRooms((prev) => (prev.some((x) => x.id === r.id) ? prev : [...prev, r]));
    setRoomId(r.id);
    setNewRoom('');
    setTab('all');
  }

  function startRename(r: Room) {
    setEditingId(r.id);
    setEditName(r.name);
  }

  async function commitRename(r: Room) {
    if (editingId !== r.id) return;
    setEditingId(null);
    const name = editName.trim();
    if (!name || name === r.name) return;
    const res = await (window as any).desk.renameRoom({ roomId: r.id, name });
    if (!res?.ok) {
      setErr(res?.error || '重命名失败');
      return;
    }
    setRooms((prev) => prev.map((x) => (x.id === r.id ? res.room : x)));
    setErr('');
  }

  async function removeRoom(r: Room) {
    if (rooms.length <= 1) return;
    const yes = window.confirm(`删除房间「${r.name}」？\n\n该房间的消息记录和成员会话绑定会被清空（工作区里的文件不删）。`);
    if (!yes) return;
    const res = await (window as any).desk.deleteRoom({ roomId: r.id });
    if (!res?.ok) {
      setErr(res?.error || '删除失败');
      return;
    }
    const left: Room[] = res.rooms || [];
    setRooms(left);
    setMessages((prev) => prev.filter((m) => m.roomId !== r.id));
    if (roomId === r.id) {
      setRoomId(res.fallbackRoomId || left[0]?.id || '');
      setTab('all');
      setPlan(null);
    }
    setErr('');
  }

  async function showLog(m: Message) {
    const r = await (window as any).desk.getLog({ turnId: m.turnId });
    setLogView({
      title: `${nameOf(m.memberId)} 的原始日志 · ${m.turnId?.slice(0, 8)}`,
      text: r.ok ? r.text || '（日志为空）' : `读取失败：${r.error || ''}`,
    });
  }

  async function makePlan() {
    const goal = draft.trim();
    if (!goal) {
      setErr('先在输入框里写目标，再点「规划」');
      return;
    }
    setPlanning(true);
    setErr('');
    try {
      const r = await (window as any).desk.plan({ goal });
      if (!r.ok) setErr(r.error || '规划失败');
      else setPlan(r.plan);
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    }
    setPlanning(false);
  }

  async function dispatchPlan() {
    if (!plan || dispatching) return;
    setDispatching(true);
    setErr('');
    try {
      const r = await (window as any).desk.dispatchPlan({ roomId, plan });
      if (!r.ok) setErr(r.error || '派发失败');
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    }
    setDispatching(false);
    setPlan(null);
    setDraft('');
  }

  const activeList = Object.values(active).filter((d) => tab === 'all' || d.memberId === tab);
  const isBusy = (id: string) => Object.values(active).some((d) => d.memberId === id);
  const enabledMembers = members.filter((m) => m.enabled);

  return (
    <div className="app">
      <aside className="side">
        <div className="side-head">
          <div className="brand">
            <span className="mk" />
            <span>
              DUO<em>//</em>AGENT
            </span>
          </div>
          <div className="ver">{version ? `v${version}` : ''}</div>
        </div>

        <div className="sec">ROOMS · 房间</div>
        <div className="rooms">
          {rooms.map((r, i) => {
            const editing = editingId === r.id;
            return (
              <div
                key={r.id}
                className={'room' + (r.id === roomId ? ' on' : '') + (editing ? ' edit' : '')}
                title={editing ? undefined : r.name}
                onClick={() => {
                  if (editing) return;
                  setRoomId(r.id);
                  setTab('all');
                }}
              >
                <span className="idx">{pad2(i + 1)}</span>
                {editing ? (
                  <input
                    className="redit"
                    autoFocus
                    value={editName}
                    maxLength={60}
                    onChange={(e) => setEditName(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onBlur={() => commitRename(r)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitRename(r);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingId(null);
                      }
                    }}
                  />
                ) : (
                  <span className="rname">{r.name}</span>
                )}
                {!editing && (
                  <span className="racts">
                    <button
                      className="ract"
                      title="重命名"
                      onClick={(e) => {
                        e.stopPropagation();
                        startRename(r);
                      }}
                    >
                      ✎
                    </button>
                    {rooms.length > 1 && (
                      <button
                        className="ract del"
                        title="删除房间"
                        onClick={(e) => {
                          e.stopPropagation();
                          removeRoom(r);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </span>
                )}
              </div>
            );
          })}
        </div>
        <div className="newroom">
          <input
            className="in"
            value={newRoom}
            onChange={(e) => setNewRoom(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') createRoom();
            }}
            placeholder="新房间名…"
          />
          <button className="plus" onClick={createRoom} title="新建房间">
            +
          </button>
        </div>

        <div className="sec">AGENTS · 成员</div>
        {members.map((m) => (
          <div key={m.id} className={'member' + (m.enabled ? '' : ' off')}>
            <span className={'dot ' + (!m.enabled ? 'off' : isBusy(m.id) ? 'run' : 'ok')} />
            <span className="nm">{m.name}</span>
            <span className={'st' + (m.enabled && isBusy(m.id) ? ' run' : '')}>{m.enabled ? (isBusy(m.id) ? '运行中' : '空闲') : '未启用'}</span>
          </div>
        ))}

        <div className="sidefoot">
          <div className="tip">打 @ 选成员 · @all 广播 · 无 @ 不发（成员页签里默认发给该成员）</div>
          <div className="rowf">
            <span>
              {enabledMembers.length} / {members.length} ONLINE
            </span>
            <span className="sig">AHZHANGKE</span>
          </div>
        </div>
      </aside>

      <main className="main">
        <header className="tabs">
          <button className={'tab' + (tab === 'all' ? ' on' : '')} onClick={() => setTab('all')}>
            <span className="n">00</span>群聊
          </button>
          {enabledMembers.map((m, i) => (
            <button key={m.id} className={'tab' + (tab === m.id ? ' on' : '')} onClick={() => setTab(m.id)}>
              <span className="n">{pad2(i + 1)}</span>
              {m.name}
            </button>
          ))}
        </header>

        {selfcheck.some((x) => !x.ok) && (
          <div className="selfcheck">
            {selfcheck
              .filter((x) => !x.ok)
              .map((x) => (
                <div key={x.id}>
                  ⚠ 自检 {x.name}：{x.messages.join('；')}
                </div>
              ))}
          </div>
        )}

        <div className="list" ref={listRef}>
          {shown.length === 0 && activeList.length === 0 && (
            <div className="empty">
              <span className="line">// no messages yet</span>
              还没有消息。试试：@dsh 你好
            </div>
          )}

          {shown.map((m) => {
            if (m.sender === 'user') {
              return (
                <div key={m.id} className="row user">
                  <div className="bub u">{m.text}</div>
                </div>
              );
            }
            const isCoord = m.memberId === 'coordinator';
            return (
              <div key={m.id} className="row">
                <div className="ava" style={{ color: colorOf(m.memberId) }}>
                  {avaOf(m.memberId)}
                </div>
                <div className="body">
                  <div className="meta">
                    <span className="nm">{nameOf(m.memberId)}</span>
                    <span className={'st ' + stClass(m.status)}>{stLabel(m.status)}</span>
                    {m.durationMs ? <span className="t">{(m.durationMs / 1000).toFixed(1)}s</span> : null}
                    {m.turnId ? (
                      <button className="btn" onClick={() => showLog(m)}>
                        日志
                      </button>
                    ) : null}
                  </div>
                  {isCoord ? (
                    <div className="coord">
                      <div className="hh">COORDINATOR · 协调者汇总</div>
                      <div className="ctext">{m.text.replace(/^【协调者汇总】\s*/, '')}</div>
                    </div>
                  ) : (
                    <div className={'bub m' + (m.status === 'failed' ? ' bad' : '')}>{m.text}</div>
                  )}
                  {m.artifacts && m.artifacts.length > 0 && (
                    <div className="arts">
                      {m.artifacts.map((a) => (
                        <button key={a.path} className="chip" title={a.path} onClick={() => (window as any).desk.openArtifact({ path: a.path })}>
                          ▤ {baseName(a.path)} · {fmtSize(a.size)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {activeList.map((d) => (
            <div key={d.turnId} className="row">
              <div className="ava" style={{ color: colorOf(d.memberId) }}>
                {avaOf(d.memberId)}
              </div>
              <div className="body">
                <div className="meta">
                  <span className="nm">{nameOf(d.memberId)}</span>
                  <span className="run">运行中…</span>
                  {d.tool ? <span className="tool">{d.tool}</span> : null}
                  <button className="btn" onClick={() => (window as any).desk.cancel(d.turnId)}>
                    取消
                  </button>
                </div>
                <div className="bub m dim">{d.text || '思考中…'}</div>
              </div>
            </div>
          ))}
        </div>

        {err && <div className="err">{err}</div>}

        {plan && (
          <div className="plan">
            <div className="ph">
              <span>
                <b>协调者计划</b>
                {plan.summary ? `：${plan.summary}` : ''}
              </span>
              <button className="x" onClick={() => setPlan(null)}>
                放弃
              </button>
            </div>
            {plan.assignments.map((a, i) => (
              <div key={i} className="pitem">
                <span className="tag">{nameOf(a.member)}</span>
                <span>{a.task}</span>
              </div>
            ))}
            <div className="prow">
              <button className="go" onClick={dispatchPlan} disabled={dispatching}>
                {dispatching ? '派发中…（等回执并汇总）' : `确认派发（${plan.assignments.length} 条）`}
              </button>
            </div>
          </div>
        )}

        <div className="comp">
          {suggestion && suggestion.list.length > 0 && (
            <div className="sugg">
              {suggestion.list.map((m) => (
                <button key={m.id} onMouseDown={(e) => { e.preventDefault(); pick(m.id); }}>
                  @{m.id} <span>{m.name}</span>
                </button>
              ))}
            </div>
          )}
          <textarea
            className="ta"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
            placeholder="输入消息，@dsh / @codex / @豆包 / @all …（Enter 发送，Shift+Enter 换行）"
          />
          <div className="cbtns">
            <button
              className="cbtn planb"
              onClick={() => (planning ? (window as any).desk.cancelPlan() : makePlan())}
              title="让协调者把输入框里的目标拆成分派计划（规划中再点可取消）"
            >
              {planning ? '取消规划' : '规划'}
            </button>
            <button className="cbtn pri" onClick={send}>
              发送
            </button>
          </div>
        </div>
      </main>

      {logView && (
        <div className="mask" onClick={() => setLogView(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="mh">
              <span>{logView.title}</span>
              <button onClick={() => setLogView(null)}>关闭</button>
            </div>
            <pre className="mb">{logView.text}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
