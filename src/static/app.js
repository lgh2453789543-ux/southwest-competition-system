const SESSION_KEY = "southwest-competition-session";
const DEMO_PASSWORD = "demo123!";
const ROLE_LABELS = {
  developer: "开发者",
  referee: "裁判",
  player: "选手",
  judge: "评委",
  projection: "投屏"
};
const MENU_ITEMS = [
  { id: "overview", label: "赛事总控台", icon: "总" },
  { id: "schedule", label: "赛程与分组", icon: "程" },
  { id: "scores", label: "成绩与晋级", icon: "分" },
  { id: "teams", label: "队伍与选手", icon: "队" },
  { id: "questions", label: "题库与重赛", icon: "题" },
  { id: "judges", label: "评委评分监控", icon: "评" },
  { id: "projection", label: "投屏预览", icon: "屏" }
];
const PHASE_NAMES = [
  "第一环节",
  "第二环节",
  "第三环节",
  "第四环节",
  "第五环节"
];
let token = sessionStorage.getItem(SESSION_KEY) || "";
let currentUser = null;
let currentState = null;
let currentMenu = "overview";
let socket = null;
let toastTimer = null;

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
  });
}

function statusText(status) {
  return {
    not_started: "待开始",
    running: "进行中",
    pending_settlement: "待裁判结算",
    settled: "已结算"
  }[status] || status;
}

function scoreText(value) {
  return value == null ? "—" : Number(value).toFixed(2).replace(/\.00$/, "");
}

async function api(path, options) {
  const init = options || {};
  const headers = new Headers(init.headers || {});
  if (token) headers.set("Authorization", "Bearer " + token);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(path, Object.assign({}, init, { headers: headers }));
  let payload = {};
  try { payload = await response.json(); } catch (error) { payload = {}; }
  if (!response.ok) {
    if (response.status === 401 && token) clearCurrentSession();
    throw new Error(payload.detail || "请求失败，请稍后重试");
  }
  return payload;
}

function showToast(message, kind) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.className = "toast visible" + (kind ? " " + kind : "");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(function () { toast.className = "toast"; }, 3200);
}

function showLogin() {
  document.getElementById("login-view").classList.remove("is-hidden");
  document.getElementById("console-view").classList.add("is-hidden");
  document.getElementById("login-error").textContent = "";
}

function showConsole() {
  document.getElementById("login-view").classList.add("is-hidden");
  document.getElementById("console-view").classList.remove("is-hidden");
  const user = currentUser || {};
  document.getElementById("user-name").textContent = user.username || "赛事账号";
  document.getElementById("user-role").textContent = ROLE_LABELS[user.role] || "账号";
  document.getElementById("top-user-role").textContent = ROLE_LABELS[user.role] || "账号";
  document.getElementById("user-avatar").textContent = (ROLE_LABELS[user.role] || "账").slice(0, 1);
  const shell = document.getElementById("console-view");
  shell.classList.toggle("projection-mode", user.role === "projection");
  shell.classList.toggle("player-mode", user.role === "player");
  shell.classList.toggle("judge-mode", user.role === "judge");
  renderMenu();
}

async function login(username, password) {
  const result = await api("/api/login", {
    method: "POST",
    body: JSON.stringify({ username: username, password: password })
  });
  token = result.token;
  currentUser = result.user;
  sessionStorage.setItem(SESSION_KEY, token);
  currentMenu = "overview";
  showConsole();
  await refreshState();
  connectSocket();
}

function clearCurrentSession() {
  if (socket) {
    socket.close();
    socket = null;
  }
  token = "";
  currentUser = null;
  currentState = null;
  sessionStorage.removeItem(SESSION_KEY);
  showLogin();
}

async function logout() {
  try { await api("/api/logout", { method: "POST" }); } catch (error) {}
  clearCurrentSession();
}

function connectSocket() {
  if (!token || socket) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(protocol + "//" + location.host + "/ws");
  socket.addEventListener("open", function () {
    socket.send(JSON.stringify({ token: token }));
    updateSyncStatus(true);
  });
  socket.addEventListener("message", function (event) {
    let message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (message.type === "refresh") refreshState();
    if (message.type === "state") {
      currentState = message.payload;
      renderCurrentPage();
    }
  });
  socket.addEventListener("close", function () {
    socket = null;
    updateSyncStatus(false);
    if (token) window.setTimeout(connectSocket, 1800);
  });
  socket.addEventListener("error", function () {
    updateSyncStatus(false);
  });
}

function updateSyncStatus(connected) {
  const status = document.getElementById("sync-status");
  status.classList.toggle("offline", !connected);
  status.lastChild.textContent = connected ? "实时同步" : "重新连接中";
}

async function refreshState() {
  if (!token) return;
  try {
    currentState = await api("/api/state");
    renderCurrentPage();
  } catch (error) {
    showToast(error.message, "error");
  }
}

function renderMenu() {
  const menu = document.getElementById("menu");
  if (!currentUser || !["developer", "referee"].includes(currentUser.role)) {
    menu.innerHTML = "";
    return;
  }
  let html = '<p class="menu-label">赛事运行</p>';
  MENU_ITEMS.slice(0, 3).forEach(function (item) {
    html += menuButton(item);
  });
  html += '<p class="menu-label">赛事资料与现场</p>';
  MENU_ITEMS.slice(3).forEach(function (item) {
    html += menuButton(item);
  });
  if (currentUser.role === "developer") {
    html += '<p class="menu-label">系统管理</p>';
    html += menuButton({ id: "system", label: "账号与运行说明", icon: "管" });
  }
  menu.innerHTML = html;
  menu.querySelectorAll("[data-menu]").forEach(function (button) {
    button.addEventListener("click", function () {
      currentMenu = button.dataset.menu;
      renderMenu();
      renderCurrentPage();
      document.getElementById("main-content").focus();
    });
  });
}

function menuButton(item) {
  return '<button class="menu-item ' + (currentMenu === item.id ? "active" : "") + '" type="button" data-menu="' +
    escapeHtml(item.id) + '"><span class="menu-icon" aria-hidden="true">' + escapeHtml(item.icon) +
    '</span><span>' + escapeHtml(item.label) + "</span></button>";
}

function renderCurrentPage() {
  if (!currentState || !currentUser) return;
  const titleMap = {
    overview: "赛事总控台",
    schedule: "赛程与分组",
    scores: "成绩与晋级",
    teams: "队伍与选手",
    questions: "题库与重赛",
    judges: "评委评分监控",
    projection: "投屏预览",
    system: "账号与运行说明"
  };
  document.getElementById("page-title").textContent = titleMap[currentMenu] || "赛事总控台";
  if (currentUser.role === "player") return renderPlayer();
  if (currentUser.role === "judge") return renderJudge();
  if (currentUser.role === "projection" || currentMenu === "projection") return renderProjection();
  if (currentMenu === "schedule") return renderSchedule();
  if (currentMenu === "scores") return renderScores();
  if (currentMenu === "teams") return renderTeams();
  if (currentMenu === "questions") return renderQuestions();
  if (currentMenu === "judges") return renderJudges();
  if (currentMenu === "system") return renderSystem();
  renderOverview();
}

function phaseStrip(state) {
  let html = '<div class="phase-strip" aria-label="五个比赛环节">';
  PHASE_NAMES.forEach(function (name, index) {
    const phaseNo = index + 1;
    let className = "phase-step";
    if (phaseNo === state.current_phase) className += " current";
    else if (phaseNo < state.current_phase) className += " complete";
    html += '<div class="' + className + '"><span class="phase-number">' + phaseNo +
      '</span><span><strong>' + name + '</strong><small>' +
      (phaseNo === state.current_phase ? "当前环节" : phaseNo < state.current_phase ? "已完成或已结算" : "等待推进") +
      "</small></span></div>";
  });
  return html + "</div>";
}

function pageHeading(title, subtitle, actions) {
  return '<div class="page-heading"><div><h1>' + title + '</h1><p>' + subtitle +
    '</p></div><div class="heading-actions">' + (actions || "") + "</div></div>";
}

function statusBanner(state) {
  let className = "status-banner";
  if (state.status === "running") className += " running";
  if (state.status === "pending_settlement") className += " pending";
  let detail = "裁判确认结算后，才能进入下一环节。";
  if (state.status === "running") detail = "当前环节正在进行，选手端和投屏端会同步刷新。";
  if (state.status === "pending_settlement") detail = "核对成绩后由裁判确认；确认前不能开始下一环节。";
  if (state.status === "settled") detail = "本环节已由裁判确认结算，可以推进到下一环节。";
  return '<div class="' + className + '"><div class="status-copy"><span class="status-indicator"></span><span><strong>' +
    statusText(state.status) + " · " + currentState.phase_name + "</strong><small>" + detail +
    '</small></span></div><span class="status-tag">第 ' + state.current_phase + " / 5 环节</span></div>";
}

function statCard(label, value, note) {
  return '<article class="stat-card"><p>' + label + '</p><strong>' + value + '</strong><small>' + note + "</small></article>";
}

function teamRows(teams, phase) {
  if (!teams.length) return '<tr><td colspan="7" class="empty-state">当前环节尚无参赛队伍</td></tr>';
  return teams.map(function (team, index) {
    const members = team.players.map(function (player) { return escapeHtml(player.name); }).join("、");
    let current = phase === 1 ? team.phase1 : phase === 2 ? team.phase2 : phase === 3 ? team.phase3 :
      phase === 4 ? team.phase4 : team.judge_average;
    return '<tr><td class="rank-cell">' + (index + 1) + '</td><td class="team-cell"><strong>' +
      escapeHtml(team.name) + '</strong><small>' + members + '</small></td><td>' +
      scoreText(current) + '</td><td>' + scoreText(team.prelim_total) + '</td><td>' +
      scoreText(team.stage1_points) + '</td><td>' + scoreText(team.stage2_points) +
      '</td><td class="score-cell score-total">' + scoreText(team.final_total) + "</td></tr>";
  }).join("");
}

function scoreTable(teams, phase, showHeader) {
  const header = showHeader === false ? "" :
    '<thead><tr><th>排名</th><th>队伍 / 选手</th><th>本环节</th><th>前三环节累计</th><th>第一阶段分</th><th>第二阶段分</th><th>比赛总分</th></tr></thead>';
  return '<div class="table-wrap"><table>' + header + '<tbody>' + teamRows(teams, phase) + "</tbody></table></div>";
}

function renderOverview() {
  const data = currentState;
  const state = data.state;
  const isManager = ["developer", "referee"].includes(currentUser.role);
  const controls = isManager ? phaseControls(state) : "";
  const teams = data.teams;
  let html = pageHeading("赛事总控台", "查看当前赛程、环节状态和参赛队伍成绩。", controls);
  html += phaseStrip(state) + statusBanner(state);
  html += '<section class="stat-grid">' +
    statCard("当前参赛队伍", String(data.total_teams), "仅显示仍在当前环节参赛的队伍") +
    statCard("当前环节", String(state.current_phase).padStart(2, "0") + " / 05", data.phase_name) +
    statCard("当前分组", state.group_no + " / " + state.group_count, "按批次推进") +
    statCard("赛事阶段分", state.current_phase <= 4 ? "第一阶段" : "第二阶段", "结算后按排名赋阶段分") +
    "</section>";
  html += '<div class="content-grid"><section class="card"><div class="card-header"><div><h2>当前仍在比赛的队伍</h2><p>淘汰队伍不会出现在后续环节榜单</p></div><span class="active-tag">实时积分</span></div>' +
    scoreTable(teams, state.current_phase) + "</section>";
  html += '<aside class="ops-stack">' + renderQuickOperations(state) + "</aside></div>";
  document.getElementById("main-content").innerHTML = html;
  bindPhaseControls();
  bindQuickOperations();
}

function phaseControls(state) {
  let buttons = "";
  if (state.status === "not_started") buttons += '<button class="button button-primary" data-action="start">开始本环节</button>';
  if (state.status === "running") {
    buttons += '<button class="button button-secondary" data-action="complete-group">本组完成 / 下一组</button>';
  }
  if (state.status === "pending_settlement") buttons += '<button class="button button-amber" data-action="settle">确认结算</button>';
  if (state.status === "settled" && state.current_phase < 5) buttons += '<button class="button button-primary" data-action="advance">进入下一环节</button>';
  return buttons;
}

function renderQuickOperations(state) {
  let html = '<section class="card"><div class="card-header"><div><h2>裁判操作</h2><p>关键动作会记录操作人和时间</p></div></div><div class="card-body"><div class="ops-stack">';
  if (state.current_phase === 2 && state.status === "running") {
    html += '<div class="operation-box"><h3>抢答控制</h3><p>倒计时结束前点击无效；同组仅第一位选手获得答题机会。</p><div class="toolbar"><button class="button button-primary" data-action="buzzer-start">开始3秒倒计时</button><span id="countdown" class="status-tag"></span></div>';
    if (state.buzz_winner_team_id) html += '<p class="success-box">队伍已抢到答题权。裁判判定后将直接加10分或扣10分。</p><div class="toolbar"><button class="button button-secondary" data-action="buzz-correct">回答正确 +10</button><button class="button button-danger" data-action="buzz-wrong">回答错误 −10</button></div>';
    html += "</div>";
  }
  if (state.current_phase === 1 && state.status === "running") {
    html += '<div class="operation-box"><h3>录入第一环节个人分</h3><p>录入三位选手分数，系统自动计算队伍平均分。</p><form id="phase1-form" class="inline-form"><div class="field full"><label for="player-select">选手</label><select id="player-select" class="select" required></select></div><div class="field"><label for="player-score">个人得分 / 100</label><input id="player-score" class="input" type="number" min="0" max="100" step="0.01" required></div><button class="button button-primary" type="submit">保存成绩</button></form></div>';
  }
  if (state.current_phase === 3 && state.status === "running") {
    html += '<div class="operation-box"><h3>第三环节计分</h3><p>正确加所选档位分，错误扣所选档位分，直接计入队伍总分。</p><form id="phase3-form" class="inline-form"><div class="field"><label>队伍</label><select id="score-team" class="select" required></select></div><div class="field"><label>判定结果</label><select id="score-result" class="select"><option value="correct">正确</option><option value="wrong">错误</option></select></div><div class="field"><label>档位</label><select id="score-tier" class="select"><option value="10">10分</option><option value="20">20分</option><option value="30">30分</option></select></div><button class="button button-primary" type="submit">记录分数</button></form></div>';
  }
  if (state.current_phase === 4 && state.status === "running") {
    html += '<div class="operation-box"><h3>复活赛计分</h3><p>单独记录环节分，前两名复活；分数不加入前三环节累计。</p><form id="phase4-form" class="inline-form"><div class="field"><label>队伍</label><select id="score-team" class="select" required></select></div><div class="field"><label>复活赛得分</label><input id="revival-score" class="input" type="number" step="0.01" required></div><button class="button button-primary" type="submit">记录分数</button></form></div>';
  }
  if (state.status === "running" && state.current_phase >= 2 && state.current_phase <= 4) {
    html += '<div class="operation-box"><h3>重赛当前组</h3><p>作废本次成绩并从题库重新抽题；新题会排除本组队伍以前做过的题。</p><button class="button button-danger button-small" data-action="replay">重赛本组</button></div>';
  }
  if (state.status === "settled") {
    html += '<div class="operation-box"><h3>环节已结算</h3><p>下一环节尚未开始。进入下一环节前，投屏和选手端仍显示当前结算状态。</p></div>';
  }
  html += "</div></div></section>";
  return html;
}

function bindPhaseControls() {
  document.querySelectorAll("[data-action]").forEach(function (button) {
    button.addEventListener("click", async function () {
      const action = button.dataset.action;
      try {
        if (action === "start") await api("/api/phase/start", { method: "POST" });
        if (action === "complete-group") await api("/api/phase/complete-group", { method: "POST" });
        if (action === "settle") await api("/api/phase/settle", { method: "POST" });
        if (action === "advance") await api("/api/phase/advance", { method: "POST" });
        if (action === "buzzer-start") await api("/api/buzzer/start", { method: "POST", body: JSON.stringify({ seconds: 3 }) });
        if (action === "buzz-correct") await api("/api/buzzer/result", { method: "POST", body: JSON.stringify({ correct: true }) });
        if (action === "buzz-wrong") await api("/api/buzzer/result", { method: "POST", body: JSON.stringify({ correct: false }) });
        if (action === "replay") await api("/api/phase/replay", { method: "POST", body: JSON.stringify({}) });
        if (action === "draw") await api("/api/questions/draw", { method: "POST" });
        await refreshState();
        showToast("操作已提交", "success");
      } catch (error) {
        showToast(error.message, "error");
      }
    });
  });
  const start = document.querySelector("[data-action='buzzer-start']");
  if (start && currentState.state.countdown_end_ms) tickCountdown();
  bindScoreForms();
}

function bindScoreForms() {
  const form1 = document.getElementById("phase1-form");
  if (form1) {
    loadPlayersIntoSelect();
    form1.addEventListener("submit", async function (event) {
      event.preventDefault();
      try {
        await api("/api/scores/phase1", {
          method: "POST",
          body: JSON.stringify({
            participant_id: Number(document.getElementById("player-select").value),
            score: Number(document.getElementById("player-score").value)
          })
        });
        form1.reset();
        await refreshState();
        showToast("选手成绩已保存，队伍平均分已更新", "success");
      } catch (error) { showToast(error.message, "error"); }
    });
  }
  ["phase3-form", "phase4-form"].forEach(function (id) {
    const form = document.getElementById(id);
    if (!form) return;
    populateTeamSelect();
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      const isThree = id === "phase3-form";
      const tier = isThree ? Number(document.getElementById("score-tier").value) : Number(document.getElementById("revival-score").value);
      const correct = !isThree || document.getElementById("score-result").value === "correct";
      try {
        await api("/api/scores/team", {
          method: "POST",
          body: JSON.stringify({
            phase: isThree ? 3 : 4,
            team_id: Number(document.getElementById("score-team").value),
            value: isThree ? (correct ? tier : -tier) : tier,
            kind: isThree ? "answer" : "score",
            note: isThree ? "第三环节档位判分" : "复活赛计分"
          })
        });
        form.reset();
        await refreshState();
        showToast("队伍环节分已更新", "success");
      } catch (error) { showToast(error.message, "error"); }
    });
  });
}

async function loadPlayersIntoSelect() {
  const select = document.getElementById("player-select");
  if (!select) return;
  try {
    const result = await api("/api/players");
    select.innerHTML = result.players.map(function (player) {
      return '<option value="' + player.id + '">' + escapeHtml(player.team_name) + " · " +
        escapeHtml(player.name) + "（" + player.member_no + "）</option>";
    }).join("");
  } catch (error) { showToast(error.message, "error"); }
}

function populateTeamSelect() {
  const select = document.getElementById("score-team");
  if (!select || !currentState) return;
  select.innerHTML = currentState.teams.map(function (team) {
    return '<option value="' + team.id + '">' + escapeHtml(team.name) + "</option>";
  }).join("");
}

function tickCountdown() {
  const target = document.getElementById("countdown");
  if (!target || !currentState || !currentState.state.countdown_end_ms) return;
  function draw() {
    const remaining = Math.max(0, currentState.state.countdown_end_ms - Date.now());
    target.textContent = remaining > 0 ? (remaining / 1000).toFixed(1) + " 秒" : "可以抢答";
    if (remaining > 0 && document.body.contains(target)) window.setTimeout(draw, 80);
  }
  draw();
}

function renderSchedule() {
  const data = currentState;
  const state = data.state;
  const groupInfo = data.phase_team_counts[state.current_phase] || (state.current_phase === 1 ? 38 : 0);
  let html = pageHeading("赛程与分组", "裁判推进环节和分组；只有本环节结算后才能进入下一环节。", phaseControls(state));
  html += phaseStrip(state) + statusBanner(state);
  html += '<section class="content-grid"><article class="card"><div class="card-header"><div><h2>环节控制</h2><p>当前第 ' + state.current_phase + " 环节，第 " +
    state.group_no + " / " + state.group_count + " 组</p></div></div><div class=\"card-body\"><div class=\"ops-stack\">";
  html += '<div class="operation-box"><h3>当前参赛范围</h3><p>投屏只列出本环节仍参赛的队伍。当前环节人数来自已结算的晋级结果。</p><span class="active-tag">' + data.total_teams + " 支队伍</span></div>";
  html += '<div class="operation-box"><h3>本组进度</h3><p>本环节最多分为 ' + state.group_count + " 批。完成本组后，系统切换到下一组；最后一组完成后进入待裁判结算。</p><div class=\"progress-track\"><div class=\"progress-fill\" style=\"width:" +
    Math.round(state.group_no / state.group_count * 100) + '%"></div></div></div>';
  html += '<div class="operation-box"><h3>结算闸门</h3><p>待裁判确认结算后，才生成晋级名单和阶段排名分。未结算时下一环节按钮不可用。</p></div>';
  html += "</div></div></article><article class=\"card\"><div class=\"card-header\"><div><h2>环节得分口径</h2><p>已确认的赛事规则</p></div></div><div class=\"card-body\">";
  html += '<ul class="rule-list"><li>第一环节录入114名选手分数，队伍分为三人平均分。</li><li>第二环节抢答答对加10分，答错扣10分，直接计入队伍总分。</li><li>第三环节选择10、20或30分档，答错扣相应分数。</li><li>第四环节单独计分，复活赛前两名进入第五环节。</li><li>第一阶段名次分为50至39分；第五环节按评委平均分排名赋分。</li></ul>';
  html += "</div></article></section>";
  document.getElementById("main-content").innerHTML = html;
  bindPhaseControls();
}

function renderScores() {
  const data = currentState;
  let html = pageHeading("成绩与晋级", "环节原始分、阶段排名分和比赛总分分开记录。", "");
  html += '<section class="stat-grid">' +
    statCard("当前环节参赛队", String(data.total_teams), "不显示已淘汰队伍") +
    statCard("第一阶段赋分", "50–39", "第一至第四环节结算后") +
    statCard("第二阶段赋分", "50–28", "第五环节排名分") +
    statCard("总分口径", "阶段分相加", "第一阶段分 + 第二阶段分") +
    "</section>";
  html += '<section class="card"><div class="card-header"><div><h2>当前环节成绩榜</h2><p>' + escapeHtml(data.phase_name) + " · " + statusText(data.state.status) + "</p></div></div>" +
    scoreTable(data.teams, data.state.current_phase) + "</section>";
  html += '<section class="card section-spaced"><div class="card-header"><div><h2>裁判分数修正</h2><p>修正会记录分数差值、操作人和原因。</p></div></div><div class="card-body"><form id="adjust-form" class="form-grid">' +
    '<div class="field"><label for="adjust-team">队伍</label><select id="adjust-team" class="select" required></select></div>' +
    '<div class="field"><label for="adjust-phase">环节</label><select id="adjust-phase" class="select"><option value="1">第一环节</option><option value="2">第二环节</option><option value="3">第三环节</option><option value="4">第四环节</option></select></div>' +
    '<div class="field"><label for="adjust-value">分数调整值</label><input id="adjust-value" class="input" type="number" step="0.01" required placeholder="例如 2 或 -2"></div>' +
    '<div class="field"><label for="adjust-note">调整原因</label><input id="adjust-note" class="input" required maxlength="300" placeholder="填写裁判修正原因"></div>' +
    '<div class="full form-actions"><button class="button button-primary" type="submit">确认修正分数</button></div></form></div></section>';
  document.getElementById("main-content").innerHTML = html;
  const teamSelect = document.getElementById("adjust-team");
  teamSelect.innerHTML = data.teams.map(function (team) { return '<option value="' + team.id + '">' + escapeHtml(team.name) + "</option>"; }).join("");
  document.getElementById("adjust-form").addEventListener("submit", async function (event) {
    event.preventDefault();
    try {
      await api("/api/scores/adjust", {
        method: "POST",
        body: JSON.stringify({
          team_id: Number(teamSelect.value),
          phase: Number(document.getElementById("adjust-phase").value),
          value: Number(document.getElementById("adjust-value").value),
          note: document.getElementById("adjust-note").value
        })
      });
      await refreshState();
      showToast("分数修正已记录", "success");
    } catch (error) { showToast(error.message, "error"); }
  });
}

async function renderTeams() {
  const container = document.getElementById("main-content");
  container.innerHTML = pageHeading("队伍与选手", "管理台账包含38支队伍和114名选手。", "") +
    '<section class="card"><div class="card-header"><div><h2>选手名册</h2><p>当前数据库使用示例队伍名称，正式名单可在后续导入。</p></div></div><div class="card-body"><p class="small-note">正在读取选手名单…</p></div></section>';
  try {
    const result = await api("/api/players");
    const rows = result.players.map(function (player) {
      return "<tr><td>" + player.team_no + "</td><td>" + escapeHtml(player.team_name) + "</td><td>" +
        player.member_no + "</td><td>" + escapeHtml(player.name) + "</td></tr>";
    }).join("");
    container.innerHTML = pageHeading("队伍与选手", "管理台账包含38支队伍和114名选手。", "") +
      '<section class="card"><div class="card-header"><div><h2>选手名册</h2><p>当前为本地测试占位名单，正式参赛名单待导入。</p></div><span class="status-tag">' +
      result.players.length + " 名选手</span></div><div class=\"card-body\"><div class=\"search-row\"><input id=\"team-search\" class=\"input\" placeholder=\"搜索队伍或选手\" aria-label=\"搜索队伍或选手\"></div><div class=\"table-wrap\"><table><thead><tr><th>队号</th><th>队伍</th><th>成员序号</th><th>选手姓名</th></tr></thead><tbody id=\"player-rows\">" +
      rows + "</tbody></table></div></div></section>";
    document.getElementById("team-search").addEventListener("input", function () {
      const query = this.value.trim().toLowerCase();
      document.querySelectorAll("#player-rows tr").forEach(function (row) {
        row.hidden = !row.textContent.toLowerCase().includes(query);
      });
    });
  } catch (error) { showToast(error.message, "error"); }
}

async function renderQuestions() {
  const canEdit = currentUser.role === "developer";
  const phaseOptions = '<option value="2">第二环节 · 抢答</option><option value="3">第三环节 · 风险选题</option><option value="4">第四环节 · 复活赛</option>';
  let html = pageHeading("题库与重赛", "重赛时排除本次参赛队伍以前做过的题，其他队伍用过的题仍可抽取。", "");
  html += '<section class="content-grid"><article class="card"><div class="card-header"><div><h2>当前组题目</h2><p>开发者维护题库，裁判负责抽题和重赛。</p></div><button class="button button-secondary button-small" data-action="draw">为当前组抽题</button></div><div id="current-questions" class="card-body"><p class="small-note">正在读取题目…</p></div></article>';
  html += '<article class="card"><div class="card-header"><div><h2>题库录入</h2><p>' + (canEdit ? "仅开发者可新增题目。" : "当前账号可抽题和重赛，不能修改题库。") + "</p></div></div><div class=\"card-body\">";
  if (canEdit) {
    html += '<form id="question-form" class="form-grid"><div class="field"><label for="question-phase">环节</label><select id="question-phase" class="select">' + phaseOptions + "</select></div><div class=\"field\" id=\"tier-field\"><label for=\"question-tier\">分档</label><select id=\"question-tier\" class=\"select\"><option value=\"10\">10分</option><option value=\"20\">20分</option><option value=\"30\">30分</option></select></div><div class=\"field full\"><label for=\"question-prompt\">题目内容</label><textarea id=\"question-prompt\" class=\"textarea\" rows=\"4\" required placeholder=\"输入题目\"></textarea></div><div class=\"field full\"><label for=\"question-answer\">答案或裁判判定提示</label><input id=\"question-answer\" class=\"input\" placeholder=\"选填\"></div><div class=\"full form-actions\"><button class=\"button button-primary\" type=\"submit\">加入题库</button></div></form>';
  } else {
    html += '<div class="warning-box">题库内容由开发者维护。当前环节、分组和本轮已经抽取的题目会显示在左侧。</div>';
  }
  html += "</div></article></section>";
  document.getElementById("main-content").innerHTML = html;
  bindPhaseControls();
  loadCurrentQuestions();
  const phaseSelect = document.getElementById("question-phase");
  if (phaseSelect) {
    phaseSelect.addEventListener("change", function () {
      document.getElementById("tier-field").classList.toggle("is-hidden", this.value !== "3");
    });
    phaseSelect.dispatchEvent(new Event("change"));
    document.getElementById("question-form").addEventListener("submit", async function (event) {
      event.preventDefault();
      try {
        await api("/api/questions", {
          method: "POST",
          body: JSON.stringify({
            phase: Number(phaseSelect.value),
            tier: Number(document.getElementById("question-tier").value),
            prompt: document.getElementById("question-prompt").value,
            answer: document.getElementById("question-answer").value
          })
        });
        this.reset();
        phaseSelect.dispatchEvent(new Event("change"));
        showToast("题目已加入题库", "success");
      } catch (error) { showToast(error.message, "error"); }
    });
  }
}

async function loadCurrentQuestions() {
  const target = document.getElementById("current-questions");
  if (!target) return;
  try {
    const result = await api("/api/questions/current");
    if (!result.questions.length) {
      target.innerHTML = '<div class="empty-state">当前组还没有抽题。开始比赛前，请先为本组抽题。</div>';
      return;
    }
    target.innerHTML = '<ol class="question-list">' + result.questions.map(function (question) {
      return "<li><strong>" + escapeHtml(question.slot_no) + ".</strong> " + escapeHtml(question.prompt) +
        (question.tier ? ' <span class=\"status-tag\">' + question.tier + "分档</span>" : "") +
        (question.answer ? '<p class=\"small-note\">答案提示：' + escapeHtml(question.answer) + "</p>" : "") + "</li>";
    }).join("") + "</ol>";
  } catch (error) { target.innerHTML = '<div class="warning-box">' + escapeHtml(error.message) + "</div>"; }
}

async function renderJudges() {
  const container = document.getElementById("main-content");
  container.innerHTML = pageHeading("评委评分监控", "第五环节按四项权重计算评委总分，全部30名评委确认后去掉6个最高和6个最低。", "") +
    '<section class="card"><div class="card-header"><div><h2>各队评委确认进度</h2><p>完成30 / 30后，裁判可结算第五环节。</p></div></div><div class="card-body"><p class="small-note">正在读取评委进度…</p></div></section>';
  try {
    const result = await api("/api/judge/progress");
    const rows = result.teams.map(function (team) {
      const count = Number(team.confirmed || 0);
      return "<tr><td>" + team.team_no + "</td><td>" + escapeHtml(team.name) +
        '</td><td><div class="progress-track"><div class="progress-fill" style="width:' + Math.min(100, count / 30 * 100) +
        '%"></div></div></td><td>' + count + " / 30</td></tr>";
    }).join("");
    container.innerHTML = pageHeading("评委评分监控", "第五环节按四项权重计算评委总分，全部30名评委确认后去掉6个最高和6个最低。", "") +
      '<section class="card"><div class="card-header"><div><h2>各队评委确认进度</h2><p>完成30 / 30后，裁判可结算第五环节。</p></div></div><div class="table-wrap"><table><thead><tr><th>队号</th><th>队伍</th><th>确认进度</th><th>人数</th></tr></thead><tbody>' +
      rows + "</tbody></table></div></section>";
  } catch (error) { showToast(error.message, "error"); }
}

function renderPlayer() {
  const team = currentState.teams[0];
  const state = currentState.state;
  const active = currentState.active_group_ids.includes(currentUser.team_id);
  let action = "";
  if (state.current_phase === 2 && state.status === "running" && active) {
    action = '<button id="player-buzz" class="button button-primary button-wide buzz-button" type="button">抢答</button><p class="small-note">倒计时结束前点击无效；只有当前分组可以抢答。</p>';
  } else if (state.status === "pending_settlement") {
    action = '<div class="warning-box">当前环节等待裁判确认结算，选手端暂不能进入下一环节。</div>';
  } else if (!active) {
    action = '<div class="warning-box">本队不在当前上场组。页面会随裁判推进自动更新。</div>';
  }
  const name = team ? team.name : "未关联队伍";
  const total = team ? team.prelim_total : 0;
  document.getElementById("main-content").innerHTML =
    '<section class="player-card"><p class="eyebrow">选手端 · ' + escapeHtml(currentState.role_name) + '</p><h1>' + escapeHtml(name) +
    '</h1><p class="player-member">' + (team ? team.players.map(function (p) { return escapeHtml(p.name); }).join(" · ") : "") +
    '</p><div class="player-score"><span>前三环节累计分</span><strong>' + scoreText(total) +
    '</strong></div><div class="player-stage"><span class="status-tag">第 ' + state.current_phase + " / 5 环节</span><h2>" +
    escapeHtml(currentState.phase_name) + '</h2><p>当前状态：' + statusText(state.status) + "</p></div>" + action +
    '<div class="player-stages">' + phaseStrip(state) + "</div></section>";
  const buzz = document.getElementById("player-buzz");
  if (buzz) buzz.addEventListener("click", async function () {
    buzz.disabled = true;
    try {
      const result = await api("/api/buzzer/press", { method: "POST" });
      showToast(result.message, result.accepted ? "success" : "");
    } catch (error) { showToast(error.message, "error"); }
    window.setTimeout(function () { buzz.disabled = false; }, 450);
  });
}

function renderJudge() {
  const state = currentState.state;
  const team = currentState.active_team;
  const canScore = state.current_phase === 5 && state.status === "running" && team;
  let body = "";
  if (canScore) {
    body = '<section class="card"><div class="card-header"><div><h2>当前队伍</h2><p>请在队伍表演结束后提交评分。</p></div><span class="status-tag">第 ' + state.group_no + " / 12 队</span></div><div class=\"card-body\"><h1>" +
      escapeHtml(team.name) + '</h1><p class="small-note">' + team.players.map(function (p) { return escapeHtml(p.name); }).join("、") +
      '</p><form id="judge-form"><div class="score-entry-grid">' +
      scoreInput("professional", "专业性 · 40%") +
      scoreInput("standard", "规范性 · 20%") +
      scoreInput("communication", "沟通效果 · 20%") +
      scoreInput("stage_presence", "现场感染力 · 20%") +
      '</div><p class="small-note">每项0至100分。系统按权重合成单名评委总分。</p><div class="form-actions"><button class="button button-primary" type="submit">确认并提交评分</button></div></form></div></section>';
  } else {
    body = '<section class="card"><div class="card-header"><div><h2>评分状态</h2><p>第五环节开放时，页面会自动显示当前队伍。</p></div></div><div class="card-body"><div class="empty-state">当前不在第五环节评分时段。你仍可查看当前赛程和队伍成绩。</div>' +
      scoreTable(currentState.teams, state.current_phase) + "</div></section>";
  }
  document.getElementById("main-content").innerHTML =
    pageHeading("评委工作台", "其他环节只读查看。第五环节进入本队表演后提交四项评分。", "") +
    phaseStrip(state) + statusBanner(state) + body;
  const form = document.getElementById("judge-form");
  if (form) form.addEventListener("submit", async function (event) {
    event.preventDefault();
    const payload = { team_id: team.id, confirm: true };
    ["professional", "standard", "communication", "stage_presence"].forEach(function (key) {
      payload[key] = Number(document.getElementById(key).value);
    });
    try {
      const result = await api("/api/judge/score", { method: "POST", body: JSON.stringify(payload) });
      showToast("已确认评分，综合分 " + scoreText(result.weighted), "success");
      form.querySelectorAll("input,button").forEach(function (node) { node.disabled = true; });
    } catch (error) { showToast(error.message, "error"); }
  });
}

function scoreInput(id, label) {
  return '<div class="score-entry"><label for="' + id + '">' + label +
    '</label><input id="' + id + '" type="number" min="0" max="100" step="0.1" required></div>';
}

function renderProjection() {
  const data = currentState;
  const state = data.state;
  document.getElementById("main-content").innerHTML =
    '<section class="projection-view"><header class="projection-header"><div><p class="eyebrow">SOUTHWEST REGIONAL COMPETITION</p><h1>' +
    escapeHtml(data.phase_name) + '</h1><p>第 ' + state.group_no + " / " + state.group_count + " 组 · " +
    statusText(state.status) + '</p></div><div class="projection-score">' + data.total_teams + " 支参赛队伍</div></header>" +
    '<div class="projection-body">' + scoreTable(data.teams, state.current_phase) + "</div></section>";
}

async function bindQuickOperations() {
  const form = document.getElementById("adjust-form");
  if (form) return;
  const menuQuestions = document.querySelector("[data-menu='questions']");
  if (menuQuestions) return;
}

function renderSystem() {
  const role = currentUser.role;
  const content = '<section class="card"><div class="card-header"><div><h2>本地测试账号</h2><p>只在开发环境自动创建，正式部署不提供这些默认账号。</p></div></div><div class="card-body"><div class="warning-box">测试密码统一为 demo123!。请在多个新标签页分别登录不同角色；登录令牌存放于各自标签页的 sessionStorage，不使用共享 Cookie 或 localStorage。</div><div class="table-wrap section-spaced"><table><thead><tr><th>角色</th><th>账号</th><th>测试用途</th></tr></thead><tbody><tr><td>开发者</td><td>admin</td><td>全量后台菜单与系统权限</td></tr><tr><td>裁判</td><td>referee</td><td>赛程控制、成绩修正、结算</td></tr><tr><td>评委</td><td>judge01 至 judge30</td><td>第五环节四项评分</td></tr><tr><td>选手</td><td>player001 至 player114</td><td>对应队伍和成员的选手端</td></tr><tr><td>投屏</td><td>screen</td><td>只读显示当前参赛队伍</td></tr></tbody></table></div><p class="small-note">当前登录：' + escapeHtml(role) + "。当前为本地开发数据，队伍和选手姓名是占位值。</p></div></section>";
  document.getElementById("main-content").innerHTML = pageHeading("账号与运行说明", "当前版本用于本地流程测试。", "") + content;
}

function bindGlobalEvents() {
  document.getElementById("login-form").addEventListener("submit", async function (event) {
    event.preventDefault();
    const errorNode = document.getElementById("login-error");
    errorNode.textContent = "";
    try {
      await login(document.getElementById("username").value, document.getElementById("password").value);
    } catch (error) {
      errorNode.textContent = error.message;
    }
  });
  document.querySelectorAll("[data-user]").forEach(function (button) {
    button.addEventListener("click", function () {
      document.getElementById("username").value = button.dataset.user;
      document.getElementById("password").value = DEMO_PASSWORD;
      document.getElementById("username").focus();
    });
  });
  document.getElementById("logout-button").addEventListener("click", logout);
}

async function boot() {
  bindGlobalEvents();
  if (!token) return showLogin();
  try {
    const result = await api("/api/me");
    currentUser = result.user;
    showConsole();
    await refreshState();
    connectSocket();
  } catch (error) {
    clearCurrentSession();
  }
}

boot();
