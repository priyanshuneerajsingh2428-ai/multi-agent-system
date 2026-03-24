import { useState, useEffect, useRef, useCallback } from "react";

// ── In-memory "database" ──────────────────────────────────────────────────────
const DB = {
  tasks: [
    { id: 1, title: "Review Q1 report", status: "pending", priority: "high", due: "2026-03-26", agent: "task" },
    { id: 2, title: "Prepare team standup notes", status: "done", priority: "medium", due: "2026-03-25", agent: "task" },
    { id: 3, title: "Send project proposal", status: "pending", priority: "high", due: "2026-03-27", agent: "task" },
  ],
  notes: [
    { id: 1, title: "Project Kick-off Notes", body: "Team agreed on MVP scope: auth, dashboard, API. Sprint 1 starts Monday.", created: "2026-03-24", agent: "notes" },
    { id: 2, title: "Client Call Summary", body: "Client wants bi-weekly updates. Focus on UX first. Budget confirmed.", created: "2026-03-23", agent: "notes" },
  ],
  nextTaskId: 4,
  nextNoteId: 3,
};

// ── Agent registry ─────────────────────────────────────────────────────────────
const AGENTS = {
  orchestrator: { name: "Orchestrator", color: "#f0c040", icon: "⬡", desc: "Primary coordinator" },
  calendar:     { name: "Calendar",     color: "#40c0f0", icon: "◈", desc: "Google Calendar MCP" },
  email:        { name: "Email",        color: "#f06090", icon: "◉", desc: "Gmail MCP" },
  task:         { name: "Tasks",        color: "#60f090", icon: "◎", desc: "Task database" },
  notes:        { name: "Notes",        color: "#c080f0", icon: "◐", desc: "Notes database" },
};

// ── Anthropic API call ─────────────────────────────────────────────────────────
async function callClaude(messages, system, mcpServers = [], tools = []) {
  const body = {
    model: "claude-sonnet-4-20250514",
    max_tokens: 1000,
    system,
    messages,
  };
  if (mcpServers.length) body.mcp_servers = mcpServers;
  if (tools.length) body.tools = tools;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

function extractText(data) {
  if (!data?.content) return "No response.";
  return data.content.filter(b => b.type === "text").map(b => b.text).join("\n") || "No text response.";
}

// ── Sub-agent runners ──────────────────────────────────────────────────────────
async function runCalendarAgent(task) {
  const data = await callClaude(
    [{ role: "user", content: task }],
    "You are a Calendar Agent. You can read and create Google Calendar events. Be concise and specific. Always confirm what you did.",
    [{ type: "url", url: "https://gcal.mcp.claude.com/mcp", name: "google-calendar" }]
  );
  return extractText(data);
}

async function runEmailAgent(task) {
  const data = await callClaude(
    [{ role: "user", content: task }],
    "You are an Email Agent. You can read, search, and draft Gmail messages. Be concise and specific. Always confirm what you did.",
    [{ type: "url", url: "https://gmail.mcp.claude.com/mcp", name: "gmail" }]
  );
  return extractText(data);
}

async function runTaskAgent(task) {
  const taskData = JSON.stringify(DB.tasks);
  const data = await callClaude(
    [{ role: "user", content: `Current tasks DB: ${taskData}\n\nUser request: ${task}` }],
    `You are a Task Agent managing a task database. Respond ONLY in JSON with this structure:
{
  "action": "list|add|update|delete|summary",
  "result": "human-readable result message",
  "newTask": { "title": "", "priority": "high|medium|low", "due": "YYYY-MM-DD" } (only if adding),
  "updateId": 0,
  "updateFields": {},
  "deleteId": 0
}
No markdown, no explanation outside JSON.`
  );
  const text = extractText(data);
  try {
    const clean = text.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(clean);
    if (parsed.action === "add" && parsed.newTask) {
      DB.tasks.push({ id: DB.nextTaskId++, status: "pending", agent: "task", ...parsed.newTask });
    } else if (parsed.action === "update" && parsed.updateId) {
      const t = DB.tasks.find(t => t.id === parsed.updateId);
      if (t) Object.assign(t, parsed.updateFields);
    } else if (parsed.action === "delete" && parsed.deleteId) {
      DB.tasks = DB.tasks.filter(t => t.id !== parsed.deleteId);
    }
    return parsed.result || text;
  } catch {
    return text;
  }
}

async function runNotesAgent(task) {
  const notesData = JSON.stringify(DB.notes);
  const data = await callClaude(
    [{ role: "user", content: `Current notes DB: ${notesData}\n\nUser request: ${task}` }],
    `You are a Notes Agent managing a notes database. Respond ONLY in JSON with this structure:
{
  "action": "list|add|update|delete|summary",
  "result": "human-readable result message",
  "newNote": { "title": "", "body": "" } (only if adding),
  "updateId": 0,
  "updateFields": {},
  "deleteId": 0
}
No markdown, no explanation outside JSON.`
  );
  const text = extractText(data);
  try {
    const clean = text.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(clean);
    const today = new Date().toISOString().split("T")[0];
    if (parsed.action === "add" && parsed.newNote) {
      DB.notes.push({ id: DB.nextNoteId++, created: today, agent: "notes", ...parsed.newNote });
    } else if (parsed.action === "delete" && parsed.deleteId) {
      DB.notes = DB.notes.filter(n => n.id !== parsed.deleteId);
    }
    return parsed.result || text;
  } catch {
    return text;
  }
}

// ── Orchestrator ───────────────────────────────────────────────────────────────
const ORCH_SYSTEM = `You are the Orchestrator Agent of a multi-agent system. You coordinate these sub-agents:
- CALENDAR: manage Google Calendar events (list, create, check schedule)
- EMAIL: manage Gmail (read, search, draft, check inbox)
- TASK: manage tasks (list, add, update, complete, delete tasks)
- NOTES: manage notes (list, add, update, delete notes)

Your job: Analyze the user request, decide which agents to invoke, and describe the plan.
Respond ONLY in JSON:
{
  "plan": "brief description of what you will do",
  "steps": [
    { "agent": "calendar|email|task|notes", "instruction": "specific task for this agent" },
    ...
  ],
  "synthesis_hint": "how to combine results into a final answer"
}
No markdown. No explanation outside JSON. Be decisive and practical.`;

async function orchestrate(userMessage, history) {
  const msgs = [...history, { role: "user", content: userMessage }];
  const data = await callClaude(msgs, ORCH_SYSTEM);
  const text = extractText(data);
  try {
    const clean = text.replace(/```json|```/g, "").trim();
    return JSON.parse(clean);
  } catch {
    return { plan: text, steps: [], synthesis_hint: "" };
  }
}

async function synthesize(userMessage, agentResults, hint, history) {
  const context = agentResults.map(r => `[${r.agent.toUpperCase()} AGENT]: ${r.result}`).join("\n\n");
  const data = await callClaude(
    [
      ...history,
      { role: "user", content: userMessage },
      { role: "assistant", content: `I coordinated my sub-agents. Here are their results:\n\n${context}` },
      { role: "user", content: `Now synthesize these results into a clear, helpful final response. Hint: ${hint}` }
    ],
    "You are a helpful AI assistant. Synthesize agent results into a concise, actionable final answer. Be friendly and direct."
  );
  return extractText(data);
}

// ── COMPONENT ─────────────────────────────────────────────────────────────────
export default function MultiAgentSystem() {
  const [messages, setMessages] = useState([
    {
      role: "system",
      content: "Multi-Agent System online. I coordinate Calendar, Email, Task, and Notes agents. Try: 'What's on my calendar today?' or 'Add a task to review the budget' or 'Show me my notes'.",
    },
  ]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [activeAgents, setActiveAgents] = useState({});
  const [workflow, setWorkflow] = useState([]);
  const [tasks, setTasks] = useState([...DB.tasks]);
  const [notes, setNotes] = useState([...DB.notes]);
  const [tab, setTab] = useState("tasks");
  const chatRef = useRef(null);
  const historyRef = useRef([]);

  useEffect(() => {
    if (chatRef.current) chatRef.current.scrollTop = chatRef.current.scrollHeight;
  }, [messages]);

  const refreshDB = () => {
    setTasks([...DB.tasks]);
    setNotes([...DB.notes]);
  };

  const setAgentStatus = (agent, status) => {
    setActiveAgents(prev => ({ ...prev, [agent]: status }));
  };

  const addWorkflowStep = (agent, msg, status = "running") => {
    setWorkflow(prev => [...prev, { agent, msg, status, ts: Date.now() }]);
  };

  const sendMessage = useCallback(async () => {
    const text = input.trim();
    if (!text || loading) return;
    setInput("");
    setLoading(true);
    setWorkflow([]);
    setActiveAgents({});

    const userMsg = { role: "user", content: text };
    setMessages(prev => [...prev, userMsg]);

    try {
      // Step 1: Orchestrate
      setAgentStatus("orchestrator", "running");
      addWorkflowStep("orchestrator", "Analyzing request & building plan…");
      const plan = await orchestrate(text, historyRef.current);
      setAgentStatus("orchestrator", "done");
      addWorkflowStep("orchestrator", `Plan: ${plan.plan}`, "done");

      // Step 2: Execute sub-agents in parallel
      const agentResults = [];
      const runners = {
        calendar: runCalendarAgent,
        email: runEmailAgent,
        task: runTaskAgent,
        notes: runNotesAgent,
      };

      const steps = plan.steps?.length ? plan.steps : [{ agent: "task", instruction: text }];

      await Promise.all(
        steps.map(async (step) => {
          const agentKey = step.agent?.toLowerCase();
          const runner = runners[agentKey];
          if (!runner) return;
          setAgentStatus(agentKey, "running");
          addWorkflowStep(agentKey, step.instruction);
          try {
            const result = await runner(step.instruction);
            agentResults.push({ agent: agentKey, result });
            setAgentStatus(agentKey, "done");
            addWorkflowStep(agentKey, `Done`, "done");
          } catch (e) {
            agentResults.push({ agent: agentKey, result: `Error: ${e.message}` });
            setAgentStatus(agentKey, "error");
            addWorkflowStep(agentKey, `Error: ${e.message}`, "error");
          }
        })
      );

      refreshDB();

      // Step 3: Synthesize
      setAgentStatus("orchestrator", "running");
      addWorkflowStep("orchestrator", "Synthesizing results…");
      const finalAnswer = agentResults.length
        ? await synthesize(text, agentResults, plan.synthesis_hint || "", historyRef.current)
        : plan.plan;
      setAgentStatus("orchestrator", "done");

      const assistantMsg = { role: "assistant", content: finalAnswer };
      setMessages(prev => [...prev, assistantMsg]);
      historyRef.current = [...historyRef.current, userMsg, assistantMsg].slice(-10);

    } catch (e) {
      setMessages(prev => [...prev, { role: "assistant", content: `System error: ${e.message}` }]);
    } finally {
      setLoading(false);
      setActiveAgents({});
    }
  }, [input, loading]);

  const handleKey = (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  };

  const priorityColor = { high: "#f06060", medium: "#f0c040", low: "#60c080" };
  const statusStyle = { pending: { bg: "#1a2030", color: "#f0c040" }, done: { bg: "#0d2018", color: "#60f090" } };

  return (
    <div style={{
      fontFamily: "'DM Mono', 'Fira Code', monospace",
      background: "#080c14",
      color: "#c8d8e8",
      minHeight: "100vh",
      display: "flex",
      flexDirection: "column",
      padding: "0",
    }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=DM+Mono:wght@300;400;500&family=Syne:wght@700;800&display=swap');
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { width: 4px; }
        ::-webkit-scrollbar-track { background: #0d1420; }
        ::-webkit-scrollbar-thumb { background: #2a3a50; border-radius: 2px; }
        @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.4} }
        @keyframes slideIn { from{opacity:0;transform:translateY(6px)} to{opacity:1;transform:none} }
        @keyframes spin { to{transform:rotate(360deg)} }
        .agent-chip { transition: all .2s; }
        .agent-chip.running { animation: pulse .8s infinite; }
        .send-btn:hover { background: #f0c040 !important; color: #080c14 !important; }
        .tab-btn.active { border-bottom: 2px solid #f0c040; color: #f0c040; }
        .tab-btn { background: none; border: none; color: #5a7090; cursor: pointer; padding: 6px 14px; font-family: inherit; font-size: 11px; letter-spacing: .08em; text-transform: uppercase; border-bottom: 2px solid transparent; transition: all .2s; }
        .tab-btn:hover { color: #c8d8e8; }
        .msg { animation: slideIn .3s ease; }
        textarea { resize: none; font-family: inherit; }
        textarea::placeholder { color: #3a5060; }
      `}</style>

      {/* Header */}
      <div style={{ borderBottom: "1px solid #1a2a3a", padding: "14px 24px", display: "flex", alignItems: "center", gap: 14 }}>
        <div style={{ width: 8, height: 8, borderRadius: "50%", background: "#60f090", boxShadow: "0 0 8px #60f090" }} />
        <span style={{ fontFamily: "'Syne', sans-serif", fontSize: 16, fontWeight: 800, letterSpacing: ".12em", color: "#fff" }}>MULTI-AGENT SYSTEM</span>
        <span style={{ color: "#3a5060", fontSize: 10, letterSpacing: ".1em", marginLeft: 4 }}>v1.0 · OPERATIONAL</span>
        <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
          {Object.entries(AGENTS).map(([key, a]) => (
            <div key={key} className={`agent-chip ${activeAgents[key] || ""}`} style={{
              display: "flex", alignItems: "center", gap: 5, padding: "3px 10px",
              background: activeAgents[key] === "running" ? a.color + "22" : "#0d1420",
              border: `1px solid ${activeAgents[key] === "running" ? a.color : "#1a2a3a"}`,
              borderRadius: 20, fontSize: 10, color: activeAgents[key] === "running" ? a.color : "#3a5060",
              letterSpacing: ".06em",
            }}>
              <span>{a.icon}</span>{a.name.toUpperCase()}
            </div>
          ))}
        </div>
      </div>

      {/* Main layout */}
      <div style={{ flex: 1, display: "grid", gridTemplateColumns: "1fr 320px", overflow: "hidden", maxHeight: "calc(100vh - 53px)" }}>

        {/* Left: Chat */}
        <div style={{ display: "flex", flexDirection: "column", borderRight: "1px solid #1a2a3a" }}>
          {/* Messages */}
          <div ref={chatRef} style={{ flex: 1, overflowY: "auto", padding: "20px 24px", display: "flex", flexDirection: "column", gap: 14 }}>
            {messages.map((m, i) => (
              <div key={i} className="msg" style={{ display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start" }}>
                {m.role !== "user" && (
                  <div style={{ fontSize: 9, color: "#3a5060", letterSpacing: ".1em", marginBottom: 4, paddingLeft: 2 }}>
                    {m.role === "system" ? "◈ SYSTEM" : "⬡ ORCHESTRATOR"}
                  </div>
                )}
                <div style={{
                  maxWidth: "85%", padding: "10px 14px", borderRadius: m.role === "user" ? "12px 12px 2px 12px" : "12px 12px 12px 2px",
                  background: m.role === "user" ? "#1a2a40" : m.role === "system" ? "#0d1a26" : "#0f1e30",
                  border: `1px solid ${m.role === "user" ? "#2a4060" : m.role === "system" ? "#1a2a3a" : "#1e3a50"}`,
                  fontSize: 13, lineHeight: 1.65, color: m.role === "system" ? "#5a8090" : "#c8d8e8",
                  whiteSpace: "pre-wrap",
                }}>
                  {m.content}
                </div>
              </div>
            ))}
            {loading && (
              <div style={{ display: "flex", gap: 10, alignItems: "center", paddingLeft: 4 }}>
                <div style={{ width: 14, height: 14, border: "2px solid #2a3a50", borderTop: "2px solid #f0c040", borderRadius: "50%", animation: "spin .7s linear infinite" }} />
                <span style={{ fontSize: 11, color: "#3a5060", letterSpacing: ".08em" }}>Agents processing…</span>
              </div>
            )}
          </div>

          {/* Workflow trace */}
          {workflow.length > 0 && (
            <div style={{ borderTop: "1px solid #1a2a3a", padding: "10px 20px", background: "#060a10", maxHeight: 120, overflowY: "auto" }}>
              <div style={{ fontSize: 9, color: "#3a5060", letterSpacing: ".12em", marginBottom: 6 }}>WORKFLOW TRACE</div>
              {workflow.map((w, i) => {
                const a = AGENTS[w.agent] || AGENTS.orchestrator;
                return (
                  <div key={i} style={{ display: "flex", gap: 8, alignItems: "baseline", fontSize: 11, marginBottom: 3 }}>
                    <span style={{ color: a.color, fontWeight: 500, minWidth: 90 }}>{a.icon} {a.name}</span>
                    <span style={{ color: w.status === "done" ? "#4a8060" : w.status === "error" ? "#f06060" : "#6a9090" }}>
                      {w.status === "done" ? "✓" : w.status === "error" ? "✗" : "›"} {w.msg}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Input */}
          <div style={{ borderTop: "1px solid #1a2a3a", padding: "14px 20px", display: "flex", gap: 10 }}>
            <textarea
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={handleKey}
              placeholder="Ask anything… 'What's on my calendar?', 'Add task: review budget', 'Check my emails'…"
              rows={2}
              style={{
                flex: 1, background: "#0d1420", border: "1px solid #1a2a3a", borderRadius: 8,
                color: "#c8d8e8", fontSize: 12, padding: "10px 14px", outline: "none",
              }}
            />
            <button
              className="send-btn"
              onClick={sendMessage}
              disabled={loading || !input.trim()}
              style={{
                background: "#1a2a40", border: "1px solid #2a4060", borderRadius: 8,
                color: "#f0c040", cursor: loading ? "not-allowed" : "pointer", padding: "0 18px",
                fontSize: 16, transition: "all .2s", opacity: loading || !input.trim() ? .4 : 1,
              }}
            >▶</button>
          </div>
        </div>

        {/* Right: Data panel */}
        <div style={{ display: "flex", flexDirection: "column", background: "#060a10", overflow: "hidden" }}>
          {/* Tabs */}
          <div style={{ borderBottom: "1px solid #1a2a3a", padding: "0 16px", display: "flex", gap: 4 }}>
            <button className={`tab-btn ${tab === "tasks" ? "active" : ""}`} onClick={() => setTab("tasks")}>Tasks ({tasks.length})</button>
            <button className={`tab-btn ${tab === "notes" ? "active" : ""}`} onClick={() => setTab("notes")}>Notes ({notes.length})</button>
            <button className={`tab-btn ${tab === "agents" ? "active" : ""}`} onClick={() => setTab("agents")}>Agents</button>
          </div>

          <div style={{ flex: 1, overflowY: "auto", padding: "14px 16px" }}>

            {tab === "tasks" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {tasks.length === 0 && <div style={{ color: "#3a5060", fontSize: 12, textAlign: "center", marginTop: 20 }}>No tasks</div>}
                {tasks.map(t => (
                  <div key={t.id} style={{
                    background: "#0d1420", border: "1px solid #1a2a3a", borderRadius: 8,
                    padding: "10px 12px", borderLeft: `3px solid ${priorityColor[t.priority] || "#3a5060"}`,
                  }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                      <span style={{ fontSize: 12, fontWeight: 500, color: t.status === "done" ? "#3a5060" : "#c8d8e8", textDecoration: t.status === "done" ? "line-through" : "none" }}>
                        {t.title}
                      </span>
                      <span style={{
                        fontSize: 9, padding: "2px 7px", borderRadius: 10, letterSpacing: ".06em",
                        background: (statusStyle[t.status] || statusStyle.pending).bg,
                        color: (statusStyle[t.status] || statusStyle.pending).color,
                        whiteSpace: "nowrap", flexShrink: 0,
                      }}>{t.status?.toUpperCase()}</span>
                    </div>
                    <div style={{ marginTop: 5, display: "flex", gap: 8, fontSize: 10, color: "#3a5060" }}>
                      <span style={{ color: priorityColor[t.priority] }}>● {t.priority}</span>
                      <span>due {t.due}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {tab === "notes" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {notes.length === 0 && <div style={{ color: "#3a5060", fontSize: 12, textAlign: "center", marginTop: 20 }}>No notes</div>}
                {notes.map(n => (
                  <div key={n.id} style={{
                    background: "#0d1420", border: "1px solid #1a2a3a", borderRadius: 8,
                    padding: "10px 12px", borderLeft: "3px solid #c080f0",
                  }}>
                    <div style={{ fontSize: 12, fontWeight: 500, color: "#c8d8e8", marginBottom: 4 }}>{n.title}</div>
                    <div style={{ fontSize: 11, color: "#5a7080", lineHeight: 1.5 }}>{n.body}</div>
                    <div style={{ marginTop: 6, fontSize: 10, color: "#2a3a4a" }}>{n.created}</div>
                  </div>
                ))}
              </div>
            )}

            {tab === "agents" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {Object.entries(AGENTS).map(([key, a]) => (
                  <div key={key} style={{
                    background: "#0d1420", border: `1px solid ${activeAgents[key] === "running" ? a.color + "44" : "#1a2a3a"}`,
                    borderRadius: 8, padding: "10px 12px", transition: "all .3s",
                  }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: 18, color: a.color }}>{a.icon}</span>
                      <div>
                        <div style={{ fontSize: 12, fontWeight: 500, color: "#c8d8e8" }}>{a.name} Agent</div>
                        <div style={{ fontSize: 10, color: "#3a5060" }}>{a.desc}</div>
                      </div>
                      <div style={{ marginLeft: "auto", fontSize: 9, letterSpacing: ".08em", color: activeAgents[key] === "running" ? a.color : activeAgents[key] === "done" ? "#60f090" : "#2a3a4a" }}>
                        {activeAgents[key]?.toUpperCase() || "IDLE"}
                      </div>
                    </div>
                  </div>
                ))}
                <div style={{ marginTop: 8, padding: "10px 12px", background: "#0d1420", borderRadius: 8, border: "1px solid #1a2a3a", fontSize: 11, color: "#3a5060", lineHeight: 1.6 }}>
                  <div style={{ color: "#5a7080", marginBottom: 4 }}>◈ MCP Integrations</div>
                  <div>● Google Calendar</div>
                  <div>● Gmail</div>
                  <div style={{ marginTop: 4, color: "#2a3a4a" }}>◈ Internal DB</div>
                  <div>● Tasks (in-memory)</div>
                  <div>● Notes (in-memory)</div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
