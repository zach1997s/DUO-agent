import { useEffect, useMemo, useRef, useState } from 'react';

type Member = { id: string; name: string; engine: string; enabled: boolean };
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

const COLORS = ['#2f6fed', '#8b5cf6', '#0e9f6e', '#e0701a', '#0891b2'];

export default function App() {
  const [members, setMembers] = useState<Member[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [active, setActive] = useState<Record<string, Delivery>>({});
  const [tab, setTab] = useState<string>('all');
  const [draft, setDraft] = useState('');
  const [err, setErr] = useState('');
  const [roomId, setRoomId] = useState('default');
  const [roomName, setRoomName] = useState('默认房间');
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const offs: (() => void)[] = [];
    (window as any).desk.init().then((s: any) => {
      setMembers(s.members);
      setMessages(s.messages);
      if (s.rooms && s.rooms[0]) {
        setRoomId(s.rooms[0].id);
        setRoomName(s.rooms[0].name);
      }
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
    return () => offs.forEach((f) => f());
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, active]);

  const nameOf = (id?: string) => members.find((m) => m.id === id)?.name || id || '';
  const colorOf = (id?: string) => COLORS[Math.max(0, members.findIndex((m) => m.id === id)) % COLORS.length];

  const shown = useMemo(
    () =>
      messages.filter((m) =>
        tab === 'all' ? true : m.sender === 'member' ? m.memberId === tab : (m.targets || []).includes(tab),
      ),
    [messages, tab],
  );

  const suggestion = useMemo(() => {
    const mm = /@([A-Za-z0-9_\u4e00-\u9fa5-]*)$/.exec(draft);
    if (!mm) return null;
    const q = mm[1].toLowerCase();
    const list = members.filter(
      (x) => x.enabled && (x.id.toLowerCase().includes(q) || x.name.toLowerCase().includes(q)),
    );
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

  const activeList = Object.values(active).filter((d) => tab === 'all' || d.memberId === tab);
  const isBusy = (id: string) => Object.values(active).some((d) => d.memberId === id);

  return (
    <div className="app">
      <aside className="side">
        <div className="brand">调度台</div>
        <div className="room">{roomName}</div>
        <div className="sec">成员</div>
        {members.map((m) => (
          <div key={m.id} className={'member' + (m.enabled ? '' : ' off')}>
            <span className="dot" style={{ background: m.enabled ? colorOf(m.id) : '#c3c8d0' }} />
            <span className="mname">{m.name}</span>
            <span className="mstate">{m.enabled ? (isBusy(m.id) ? '运行中' : '空闲') : '未启用'}</span>
          </div>
        ))}
        <div className="tip">输入框里打 @ 选成员；@all 广播；无 @ 不发送给任何人（成员页签里默认发给该成员）。</div>
      </aside>

      <main className="main">
        <header className="tabs">
          <button className={tab === 'all' ? 'on' : ''} onClick={() => setTab('all')}>
            群聊
          </button>
          {members
            .filter((m) => m.enabled)
            .map((m) => (
              <button key={m.id} className={tab === m.id ? 'on' : ''} onClick={() => setTab(m.id)}>
                {m.name}
              </button>
            ))}
        </header>

        <div className="list" ref={listRef}>
          {shown.length === 0 && activeList.length === 0 && (
            <div className="empty">还没有消息。试试：@dsh 你好</div>
          )}
          {shown.map((m) =>
            m.sender === 'user' ? (
              <div key={m.id} className="row user">
                <div className="bubble user">{m.text}</div>
              </div>
            ) : (
              <div key={m.id} className="row">
                <div className="ava" style={{ background: colorOf(m.memberId) }}>
                  {nameOf(m.memberId).slice(0, 1)}
                </div>
                <div className="body">
                  <div className="meta">
                    <span>{nameOf(m.memberId)}</span>
                    <span className={'st ' + (m.status || '')}>{m.status === 'done' ? '完成' : m.status === 'cancelled' ? '已取消' : m.status === 'failed' ? '失败' : ''}</span>
                    {m.durationMs ? <span className="dur">{(m.durationMs / 1000).toFixed(1)}s</span> : null}
                  </div>
                  <div className={'bubble member' + (m.status === 'failed' ? ' bad' : '')}>{m.text}</div>
                </div>
              </div>
            ),
          )}
          {activeList.map((d) => (
            <div key={d.turnId} className="row">
              <div className="ava" style={{ background: colorOf(d.memberId) }}>
                {nameOf(d.memberId).slice(0, 1)}
              </div>
              <div className="body">
                <div className="meta">
                  <span>{nameOf(d.memberId)}</span>
                  <span className="running">运行中…</span>
                  {d.tool ? <span className="tool">{d.tool}</span> : null}
                  <button className="cancel" onClick={() => (window as any).desk.cancel(d.turnId)}>
                    取消
                  </button>
                </div>
                <div className="bubble member dim">{d.text || '思考中…'}</div>
              </div>
            </div>
          ))}
        </div>

        {err && <div className="err">{err}</div>}

        <div className="composer">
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
          <button className="send" onClick={send}>
            发送
          </button>
        </div>
      </main>
    </div>
  );
}
