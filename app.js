const state = {
  commands: [],
  filter: "viewers",
  query: "",
  openCommands: new Set(),
  leaderboardQuery: "",
  leaderboardEntries: [],
  leaderboardUpdatedAt: null,
  leaderboardHidePrivileged: false
};

const body = document.getElementById("commandsBody");
const empty = document.getElementById("emptyState");
const searchInput = document.getElementById("searchInput");
const filterSelect = document.getElementById("commandFilter");
state.filter = filterSelect?.value || "viewers";

function esc(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// Preserve Cloud-owned Pokémon documentation even if an older running
// YURA Desktop instance republishes a stale commands.json.
const pokemonCloudCommands=[
  {command:"!pokemon",usage:"!pokemon",permission:"Follower",aliases:[],description:"Pierwsze użycie losuje darmowego Pokémona. Kolejne wypisują wszystkie aktualnie posiadane Pokémony (maks. 5)."},
  {command:"!pokeslots",usage:"!pokeslots / !pokeslot",permission:"Follower",aliases:["!pokeslot"],description:"Obie komendy pokazują odblokowane sloty, posiadane Pokémony i cenę następnego miejsca."},
  {command:"!pokebuy",usage:"!pokebuy",permission:"Follower",aliases:[],description:"Kupuje kolejne miejsce na stałe i automatycznie losuje Pokémona bez dodatkowej opłaty. Ceny kolejnych miejsc: 30 000, 120 000, 250 000, 400 000 YURA. Jeśli losowanie się nie uda, punkty nie są pobierane."},
  {command:"!pokeroll",usage:"!pokeroll [nazwa Pokémona]",permission:"Follower",aliases:[],description:"Ponowne losowanie kosztuje 5 000 YURA. Przy 2–5 odblokowanych miejscach zawsze podaj nazwę posiadanego Pokémona, np. !pokeroll charizard. Wolny slot dodaje nowego, pełna kolekcja zastępuje wskazanego."},
  {command:"!pokesell",usage:"!pokesell @nick 10000",permission:"Follower",aliases:[],description:"Oferuje wymianę Pokémonów z dopłatą minimum 10 000 YURA od kupującego. Oferta ważna 5 minut."},
  {command:"!pokeaccept",usage:"!pokeaccept",permission:"Follower",aliases:[],description:"Akceptuje otrzymaną ofertę wymiany Pokémonów i ustaloną dopłatę."},
  {command:"!pokecancel",usage:"!pokecancel",permission:"Everyone",aliases:[],description:"Anuluje własną aktywną ofertę handlu bez pobierania punktów."},
  {command:"!pokedecline",usage:"!pokedecline",permission:"Everyone",aliases:[],description:"Odrzuca otrzymaną ofertę wymiany bez pobierania punktów."}
].map(command=>({...command,category:"POKÉMON",source:"YURA Cloud"}));

function commandDisplayRows(commands){
  // YURA Desktop refreshes commands.json automatically. Keep public role
  // overrides here so routine syncs cannot reset the channel's access labels.
  const followers=new Set(["!dedge","!jackpot","!pokemon","!pokeroll","!pokeslots","!pokebuy","!pokesell","!pokeaccept","!tts","!tits"]);
  const explicitMods=new Set(["!donation","!donocel","!donoreset"]);
  const activeCommands=new Map(commands.map(entry=>[String(entry.command||"").toLowerCase(),entry]));
  for(const command of pokemonCloudCommands)
    activeCommands.set(command.command.toLowerCase(),{
      ...(activeCommands.get(command.command.toLowerCase())||{}),...command
    });
  const prepared=[...activeCommands.values()]
    .filter(entry=>String(entry.command||"").toLowerCase()!=="!deska")
    .map(entry=>{
      const key=String(entry.command||"").toLowerCase();
      let command={...entry,aliases:Array.isArray(entry.aliases)?[...entry.aliases]:[]};
      if(followers.has(key))command.permission="Follower";
      else if(explicitMods.has(key)||command.permission==="Według Streamer.bot")
        command.permission="Moderator";
      if(key==="!dedge"){
        command.aliases=[...new Set([...command.aliases,"!deska"])];
        command.description="Dla obserwujących (Follow). !dedge i !deska obsługują ten sam licznik śmierci. Bez argumentu +1; większą liczbę mogą podać VIP oraz moderatorzy.";
      }
      if(key==="!jackpot"){
        command.description="Tylko dla obserwujących kanał (Follow). "+String(entry.description||"").replace(/^Każdy widz może uruchomić to losowanie\.\s*/,"");
      }
      if(key==="!join"){
        command.description=String(entry.description||"")+" Podczas Jackpota mogą dołączać tylko obserwujący kanał (Follow).";
      }
      return command;
    });
  const male=prepared.find(x=>x.command==="!tts"&&x.category==="TTS");
  const female=prepared.find(x=>x.command==="!tits"&&x.category==="TTS");
  if(!male||!female)return prepared;
  return prepared.flatMap(command=>{
    if(command===female)return [];
    if(command!==male)return [command];
    return [{
      ...male,
      command:"!tts / !tits",
      usage:"!tts [tekst] · !tits [tekst]",
      description:"Dwie komendy czytania tekstu przez Streamer.bot: !tts używa głosu męskiego, a !tits głosu żeńskiego. Obie są dostępne dla osób obserwujących kanał (Follow).",
      aliases:[],
      copyUsage:male.usage,
      secondaryCommand:{command:female.command,usage:female.usage,description:female.description}
    }];
  });
}

// Both visibility groups together cover the complete public command catalog.
function isViewerCommand(command) {
  // Public commands for all viewers and followers share the Widzowie tab.
  const role=String(command.permission || "").trim().toLowerCase();
  return role === "everyone" || role === "follower" || role === "followers";
}

function renderCounts() {
  if (!filterSelect) return;
  const cards = commandDisplayRows(state.commands);
  const viewers = cards.filter(isViewerCommand).length;
  const totals = { viewers, moderation: cards.length - viewers };
  const labels = { viewers: "Widzowie", moderation: "Moderacja" };
  Array.from(filterSelect.options).forEach(option => {
    option.textContent = labels[option.value] + " · " + totals[option.value];
  });
}

function commandRole(command){
  const value=String(command.accessTier||command.permission||"").trim().toLowerCase();
  if(["broadcaster","owner","streamer","nadawca"].includes(value))return "broadcaster";
  if(value.includes("moderator")||value==="mod")return "moderator";
  if(value.includes("vip"))return "vip";
  if(value.includes("artist")||value.includes("artysta"))return "artist";
  if(value.includes("follower")||value.includes("follow")||value.includes("obserw"))return "follower";
  if(["everyone","każdy","wszyscy","all"].includes(value))return "everyone";
  return "unknown";
}
function commandMonogram(command){
  return String(command.command||"").replace(/^!/,"").replace(/[^a-z0-9]/gi,"").slice(0,2).toUpperCase()||"!";
}
// Public display groups are deliberately visual only: there are no nested
// tabs or accordions. YURA Desktop may rewrite the source categories on sync.
// Show the combined channel-basics block (nuke, commands, web, ref, dc,
// dedge/deska) last, while leaving other topical groups together.
const commandGroupOrder=[
  "info","points","gamble","raffle","pokemon","points-admin","overlay","music","alerts","tts","other","general","donations"
];
function commandVisualGroup(command){
  const name=String(command.command||"").trim().toLowerCase();
  const category=String(command.category||"").trim().toUpperCase();
  // The channel basics and manual commands form one shared block.
  if(["!ref","!dc","!dedge"].includes(name))return "general";
  if(category==="POKÉMON" || ["!pokemon","!pokeroll","!pokeslots","!pokebuy","!pokesell","!pokeaccept","!pokecancel","!pokedecline"].includes(name))return "pokemon";
  if(category==="PUNKTY — ADMIN" || ["!add","!remove"].includes(name))return "points-admin";
  if(category==="RAFFLE" || ["!raffle","!sraffle","!cancelraffle","!autoraffle","!jackpot","!join"].includes(name))return "raffle";
  if(name==="!gamble")return "gamble";
  if(category==="PUNKTY Y.U.R.A." || ["!points","!top","!transfer"].includes(name))return "points";
  if(category==="OGÓLNE")return "general";
  if(category==="INFORMACJE")return "info";
  if(category==="MUZYKA")return "music";
  if(category==="DONATIONS")return "donations";
  if(category==="ALERTY")return "alerts";
  if(category==="TTS")return "tts";
  if(category==="OVERLAY")return "overlay";
  return "other";
}

function render(){
  const query = state.query.trim().toLowerCase();
  const filtered = commandDisplayRows(state.commands).filter(command => {
    const permissionMatches = state.filter === "moderation"
      ? !isViewerCommand(command)
      : isViewerCommand(command);
    const searchSpace = [
      command.command, ...(command.aliases || []), command.usage,
      command.description, command.permission, command.category || ""
    ].join(" ").toLowerCase();
    return permissionMatches && (!query || searchSpace.includes(query));
  });
  // Keep related commands together; a thin full-width rule separates
  // groups in the flat two-column grid (no category headings or collapsed tabs).
  const sorted = filtered.map((command,index)=>({
    command,index,group:commandVisualGroup(command)
  })).sort((a,b)=>{
    const orderA=commandGroupOrder.indexOf(a.group);
    const orderB=commandGroupOrder.indexOf(b.group);
    if(orderA!==orderB)return orderA-orderB;
    // Within each group, follower-only cards come after Everyone cards.
    const followerA=commandRole(a.command)==="follower"?1:0;
    const followerB=commandRole(b.command)==="follower"?1:0;
    return followerA-followerB || a.index-b.index;
  });
  body.innerHTML = sorted.map((item,index) => {
      const command=item.command;
      const divider=index>0 && sorted[index-1].group!==item.group
        ? `<div class="command-group-divider" role="separator" aria-label="Oddzielenie grup komend"></div>`
        : "";
      const aliases = Array.isArray(command.aliases) ? command.aliases : [];
      const permission = String(command.permission || "Według konfiguracji");
      const role = commandRole(command);
      const opened = state.openCommands.has(command.command);
      const usage = command.usage || command.command;
      const metadata = [
        command.source ? `<span><b>Źródło:</b> ${esc(command.source)}</span>` : "",
        command.userCooldown != null ? `<span><b>User CD:</b> ${esc(command.userCooldown)} s</span>` : "",
        command.globalCooldown != null ? `<span><b>Global CD:</b> ${esc(command.globalCooldown)} s</span>` : ""
      ].filter(Boolean).join("");
      return divider + `
        <details class="command-info-card command-role-${role}" data-command="${esc(command.command)}" data-role="${role}" ${opened ? "open" : ""}>
          <summary class="command-info-summary">
            <span class="command-info-icon" aria-hidden="true">${esc(commandMonogram(command))}</span>
            <span class="command-info-primary">
              <strong class="command-info-name">${esc(command.command)}</strong>
              <span class="command-info-secondary">
                <span class="command-info-usage">${esc(usage)}</span>
                ${aliases.length ? `<span class="alias-count">+${aliases.length} ${aliases.length === 1 ? "alias" : "aliasy"}</span>` : ""}
              </span>
            </span>
            <span class="command-info-trailing">
              <span class="command-info-permission">${esc(permission)}</span>
              <span class="command-info-arrow" aria-hidden="true">⌄</span>
            </span>
          </summary>
          <div class="command-info-details">
            <p class="command-info-description">${esc(command.description || "Brak dodatkowego opisu.")}</p>
            <div class="command-info-field">
              <span class="command-info-label">Składnia</span>
              <div class="command-info-copy-line">
                <code>${esc(usage)}</code>
                <button class="command-copy-action copy-command" type="button" data-copy="${esc(command.copyUsage || usage)}" title="Kopiuj składnię">Kopiuj</button>
              </div>
            </div>
            ${command.secondaryCommand ? `
              <div class="command-info-field">
                <span class="command-info-label">Druga komenda · głos żeński</span>
                <div class="command-info-copy-line">
                  <code>${esc(command.secondaryCommand.usage)}</code>
                  <button class="command-copy-action copy-command" type="button" data-copy="${esc(command.secondaryCommand.usage)}" title="Kopiuj składnię żeńskiego TTS">Kopiuj</button>
                </div>
              </div>` : ""}
            ${aliases.length ? `
              <div class="command-info-field">
                <span class="command-info-label">Aliasy</span>
                <div class="command-info-aliases">
                  ${aliases.map(alias => `<button class="command-alias-copy copy-command" type="button" data-copy="${esc(alias)}" title="Kopiuj alias ${esc(alias)}">${esc(alias)}</button>`).join("")}
                </div>
              </div>` : ""}
            ${metadata ? `<div class="command-info-properties">${metadata}</div>` : ""}
          </div>
        </details>`;
  }).join("");
  empty.hidden = filtered.length !== 0;
}

const copyToast = document.getElementById("copyToast");
let copyToastTimer = null;

async function copyText(value) {
  const text = String(value || "").trim();
  if (!text) return;

  let copied = false;

  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch (_) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();

    try {
      copied = document.execCommand("copy");
    } catch (_) {
      copied = false;
    }

    textarea.remove();
  }

  if (!copyToast) return;

  copyToast.textContent = copied
    ? `SKOPIOWANO // ${text}`
    : "NIE UDAŁO SIĘ SKOPIOWAĆ";

  copyToast.hidden = false;
  copyToast.classList.toggle("is-error", !copied);

  if (copyToastTimer) {
    window.clearTimeout(copyToastTimer);
  }

  copyToastTimer = window.setTimeout(() => {
    copyToast.hidden = true;
    copyToast.classList.remove("is-error");
  }, 1600);
}

body.addEventListener("toggle", event => {
  const card = event.target.closest(".command-info-card");
  if (!card || !body.contains(card)) return;
  const key = card.dataset.command;
  if (!key) return;
  if (card.open) state.openCommands.add(key);
  else state.openCommands.delete(key);
}, true);

body.addEventListener("click", event => {
  const copyButton = event.target.closest(".copy-command");
  if (copyButton) copyText(copyButton.dataset.copy);
});

filterSelect?.addEventListener("change", () => {
  state.filter = filterSelect.value;
  render();
});

searchInput.addEventListener("input", event => {
  state.query = event.target.value;
  render();
});

fetch("./commands.json?v=32", { cache: "no-store" })
  .then(response => {
    if (!response.ok) {
      throw new Error("Nie udało się pobrać commands.json");
    }
    return response.json();
  })
  .then(data => {
    state.commands = Array.isArray(data) ? data : [];
    renderCounts();
    render();
  })
  .catch(error => {
    body.innerHTML = `<div class="commands-catalog-error">Błąd ładowania danych: ${esc(error.message)}</div>`;

  });


// ==============================
// VIEW SWITCHING + LEADERBOARD
// ==============================
const viewButtons = [...document.querySelectorAll(".side-item[data-view]")];
const commandsView = document.getElementById("commandsView");
const leaderboardView = document.getElementById("leaderboardView");
const leaderboardStatus = document.getElementById("leaderboardStatus");
const leaderboardUpdated = document.getElementById("leaderboardUpdated");
const leaderboardSearchInput = document.getElementById("leaderboardSearchInput");
const leaderboardEligibilityToggle = document.getElementById("leaderboardEligibilityToggle");
const leaderboardEligibilityLabel = document.getElementById("leaderboardEligibilityLabel");
const leaderboardPodium = document.getElementById("leaderboardPodium");
const leaderboardTopSide = document.getElementById("leaderboardTopSide");
const leaderboardList = document.getElementById("leaderboardList");
const leaderboardRows = document.getElementById("leaderboardRows");
const leaderboardEmpty = document.getElementById("leaderboardEmpty");
const aboutView = document.getElementById("aboutView");
const scheduleView = document.getElementById("scheduleView");
const statisticsView = document.getElementById("statisticsView");
const pokemonView = document.getElementById("pokemonView");
const changelogView = document.getElementById("changelogView");
const streamMapView = document.getElementById("streamMapView");
const changelogList = document.getElementById("changelogList");

let activeView = "about";
let leaderboardTimer = null;
let leaderboardBusy = false;
function formatPoints(value) {
  const number = Number(value) || 0;
  return new Intl.NumberFormat("pl-PL").format(number);
}

function formatSync(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("pl-PL", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function rankMark(rank) {
  return String(rank).padStart(2, "0");
}

function movementMarkup(entry) {
  if (entry.isNew === true) {
    return '<span class="rank-movement movement-new">NEW</span>';
  }

  const delta = Number(entry.rankDelta) || 0;

  if (delta > 0) {
    return `<span class="rank-movement movement-up">↑${delta}</span>`;
  }

  if (delta < 0) {
    return `<span class="rank-movement movement-down">↓${Math.abs(delta)}</span>`;
  }

  return '<span class="rank-movement movement-flat">—</span>';
}

// Leader portrait: use a Twitch CDN URL already present in the ranking data,
// otherwise resolve the public Twitch profile image via DecAPI. No Twitch
// OAuth tokens or secrets are required in the public website.
const leaderboardLeaderAvatarCache = new Map();
const LEADERBOARD_AVATAR_TTL_MS = 30 * 60 * 1000;
function leaderboardSafeTwitchImage(url) {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:") return null;
    if (!/(^|\.)(jtvnw\.net|twitchcdn\.net|twitch\.tv)$/.test(parsed.hostname.toLowerCase())) return null;
    return parsed.href;
  } catch {
    return null;
  }
}
function leaderboardTwitchLogin(entry) {
  const name = String(entry?.login || entry?.name || "").trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]{2,25}$/.test(name) ? name : null;
}
// Public portrait: Y.U.R.A. Cloud assigns Pokémon through Twitch chat.
// !pokemon is free on first use; !pokeroll costs 5,000 Y.U.R.A. Points.
function leaderboardPokemonArtwork(entry) {
  if (String(entry?.avatarMode ?? entry?.avatar_mode ?? '').toLowerCase() !== 'pokemon') return null;
  const id = Number(entry?.pokemonId ?? entry?.pokemon_id);
  if (!Number.isInteger(id) || id < 1 || id > 1025) return null;
  return 'https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/other/official-artwork/' + id + '.png';
}
// Consolidate the top-ten avatar requests into one Cloud -> Twitch Helix call.
// Individual DecAPI requests remain an emergency fallback for old Cloud builds.
const leaderboardAvatarRequestQueue = new Map();
let leaderboardAvatarBatchScheduled = false;
function leaderboardResolveAvatar(entry, login) {
  const pokemon=leaderboardPokemonArtwork(entry);
  if(pokemon)return Promise.resolve(pokemon);
  const direct=[
    entry?.profile_image_url,entry?.profileImageUrl,entry?.avatarUrl,
    entry?.avatar_url,entry?.avatar,entry?.profilePicture
  ].map(leaderboardSafeTwitchImage).find(Boolean);
  if(direct)return Promise.resolve(direct);
  const cached=leaderboardLeaderAvatarCache.get(login);
  if(cached && Date.now()-cached.checkedAt<LEADERBOARD_AVATAR_TTL_MS)
    return cached.promise;

  const promise=new Promise(resolve=>{
    leaderboardAvatarRequestQueue.set(login,resolve);
    if(!leaderboardAvatarBatchScheduled){
      leaderboardAvatarBatchScheduled=true;
      Promise.resolve().then(leaderboardFlushAvatarBatch);
    }
  });
  leaderboardLeaderAvatarCache.set(login,{checkedAt:Date.now(),promise});
  return promise;
}
async function leaderboardFlushAvatarBatch(){
  leaderboardAvatarBatchScheduled=false;
  const queue=[...leaderboardAvatarRequestQueue.entries()];
  leaderboardAvatarRequestQueue.clear();
  if(!queue.length)return;
  // Cloud caps each batch at 20 logins.
  for(let i=0;i<queue.length;i+=20){
    const batch=queue.slice(i,i+20);
    const names=batch.map(([login])=>login);
    let avatarData=null;
    try{
      const base=typeof YURA_CLOUD_BASE==='string'?YURA_CLOUD_BASE:
        'https://yura-cloud.heiyeshi.workers.dev';
      const response=await fetch(
        base+'/api/avatars?logins='+encodeURIComponent(names.join(',')),
        {cache:'default'}
      );
      if(response.ok){
        const data=await response.json();
        if(data && data.avatars && typeof data.avatars==='object')
          avatarData=data.avatars;
      }
    }catch(error){
      console.warn('Batch avatars unavailable; falling back to direct profile lookup',error);
    }
    await Promise.all(batch.map(async([login,resolve])=>{
      let found=leaderboardSafeTwitchImage(avatarData?.[login]);
      // This compatibility fallback stops being needed after Cloud v3.3.102 is deployed.
      if(!found && !avatarData){
        try{
          const response=await fetch('https://decapi.me/twitch/avatar/'+encodeURIComponent(login));
          if(response.ok)found=leaderboardSafeTwitchImage(await response.text());
        }catch{}
      }
      resolve(found||null);
    }));
  }
}
function leaderboardHydrateLeaderAvatar(entry) {
  const image = leaderboardPodium?.querySelector(".podium-leader-avatar");
  const login = leaderboardTwitchLogin(entry);
  if (!image || !login) return;
  const art = image.parentElement;
  art?.classList.toggle('is-pokemon', Boolean(leaderboardPokemonArtwork(entry)));
  leaderboardResolveAvatar(entry,login).then(url => {
    // Ignore stale async results when a sync changes the leader or ranking tab.
    if (!url || !image.isConnected) return;
    image.onload = () => {
      if (image.isConnected && image.naturalWidth > 0) art?.classList.add("is-loaded");
    };
    image.onerror = () => art?.classList.remove("is-loaded");
    image.src = url;
  });
}

function renderLeaderboard(data) {
  const sourceEntries = Array.isArray(data?.entries)
    ? data.entries
        .filter(item => item && item.name && Number(item.points) >= 0)
        .sort((a, b) => Number(b.points) - Number(a.points))
        .map(item => ({
          ...item,
          points: Number(item.points) || 0,
          isVip: item.isVip === true,
          isModerator: item.isModerator === true,
          isMonthlyVipExcluded: item.isMonthlyVipExcluded === true,
          rankDelta: Number(item.rankDelta) || 0,
          isNew: item.isNew === true
        }))
    : [];

  state.leaderboardEntries = sourceEntries;
  if (data?.updatedAt) state.leaderboardUpdatedAt = data.updatedAt;
  leaderboardUpdated.textContent = formatSync(state.leaderboardUpdatedAt);

  const eligibleEntries = state.leaderboardHidePrivileged
    ? sourceEntries.filter(entry => !entry.isMonthlyVipExcluded)
    : sourceEntries;

  const entries = eligibleEntries
    .slice(0, 10)
    .map((item, index) => ({
      ...item,
      rank: index + 1
    }));

  const query = state.leaderboardQuery.trim().toLowerCase();
  const matches = query
    ? entries.filter(entry => String(entry.name).toLowerCase().includes(query))
    : [];
  const matchNames = new Set(matches.map(entry => entry.name));

  if (leaderboardEligibilityToggle) {
    leaderboardEligibilityToggle.classList.toggle(
      "candidate-cta",
      !state.leaderboardHidePrivileged
    );
    leaderboardEligibilityToggle.classList.toggle(
      "show-all",
      state.leaderboardHidePrivileged
    );
    leaderboardEligibilityToggle.setAttribute(
      "aria-pressed",
      state.leaderboardHidePrivileged ? "true" : "false"
    );

    if (leaderboardEligibilityLabel) {
      leaderboardEligibilityLabel.textContent =
        state.leaderboardHidePrivileged
          ? "POKAŻ WSZYSTKICH"
          : "UKRYJ VIP-ÓW I MODÓW";
    }

    leaderboardEligibilityToggle.title =
      state.leaderboardHidePrivileged
        ? "Pokaż również stałych VIP-ów i moderatorów"
        : "Pokaż ranking kandydatów do miesięcznego VIP-a";
  }

  leaderboardPodium?.classList.toggle(
    "candidate-mode",
    state.leaderboardHidePrivileged && eligibleEntries.length > 0
  );

  if (!entries.length) {
    leaderboardStatus.textContent = "LIVE DATA";
    leaderboardStatus.classList.add("is-live");
    leaderboardPodium.hidden = true;
    if (leaderboardTopSide) leaderboardTopSide.hidden = true;
    leaderboardList.hidden = true;
    leaderboardEmpty.hidden = false;
    return;
  }

  leaderboardStatus.textContent = "LIVE DATA";
  leaderboardStatus.classList.add("is-live");
  leaderboardEmpty.hidden = true;

  // Kubon-style layout: featured #1, compact #2/#3 on the right,
  // and places #4–#10 in the ranking table below.
  const leader = entries[0];
  const leaderIsMatch = query && matchNames.has(leader.name);
  leaderboardPodium.innerHTML = `
    <article class="podium-card rank-1 ${leaderIsMatch ? "is-match" : ""}" data-rank="1" data-name="${esc(leader.name)}">
      <div class="podium-leader-art" aria-hidden="true">
        <img class="podium-leader-avatar" alt="" loading="eager" decoding="async">
      </div>
      <div class="podium-leader-main">
        <div class="podium-kicker">
          <span>LIDER RANKINGU • #1</span>
          ${movementMarkup(leader)}
        </div>
        <div class="podium-leader-identity">
          <strong class="podium-name">${esc(leader.name)}</strong>
          <div class="podium-leader-stat">
            <div class="podium-points">${formatPoints(leader.points)}</div>
            <div class="podium-unit">Y.U.R.A. POINTS</div>
          </div>
        </div>
      </div>
      <div class="podium-rank" aria-hidden="true">01</div>
    </article>
  `;
  leaderboardPodium.hidden = false;
  leaderboardHydrateLeaderAvatar(leader);

  const runners = entries.slice(1, 3);
  if (leaderboardTopSide) {
    leaderboardTopSide.innerHTML = runners.map(entry => {
      const isMatch = query && matchNames.has(entry.name);
      return `
        <article class="leaderboard-runner ${isMatch ? "is-match" : ""}" data-rank="${entry.rank}" data-name="${esc(entry.name)}">
          <div class="leaderboard-runner-header">
            <span class="leaderboard-runner-rank">MIEJSCE #${entry.rank}</span>
            ${movementMarkup(entry)}
          </div>
          <div class="leaderboard-runner-body">
            <strong class="leaderboard-runner-name">${esc(entry.name)}</strong>
            <div class="leaderboard-runner-score">
              <strong class="leaderboard-points">${formatPoints(entry.points)}</strong>
              <span class="podium-unit">Y.U.R.A. POINTS</span>
            </div>
          </div>
        </article>
      `;
    }).join("");
    leaderboardTopSide.hidden = runners.length === 0;
  }

  const remaining = entries.slice(3);
  if (remaining.length) {
    leaderboardRows.innerHTML = remaining.map(entry => {
      const isMatch = query && matchNames.has(entry.name);
      return `
        <div class="leaderboard-row ${isMatch ? "is-match" : ""}" data-rank="${entry.rank}" data-name="${esc(entry.name)}">
          <span class="leaderboard-rank">${rankMark(entry.rank)}</span>
          <strong class="leaderboard-name">
            <span>${esc(entry.name)}</span>
            ${movementMarkup(entry)}
          </strong>
          <span class="leaderboard-score-cell">
            <span class="leaderboard-points">${formatPoints(entry.points)}</span>
          </span>
        </div>
      `;
    }).join("");
    leaderboardList.hidden = false;
  } else {
    leaderboardRows.innerHTML = "";
    leaderboardList.hidden = true;
  }


  if (query) {
    if (matches.length) {
      const firstMatch = matches[0];
      leaderboardStatus.textContent = `ZNALEZIONO ${matches.length}`;
      leaderboardStatus.classList.add("is-live");
      window.requestAnimationFrame(() => {
        const target = document.querySelector(`[data-rank="${firstMatch.rank}"]`);
        target?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    } else {
      leaderboardStatus.textContent = "BRAK WYNIKÓW";
      leaderboardStatus.classList.remove("is-live");
    }
  }
}

function applyClientRankMovement(data) {
  const previousRanks = new Map(
    state.leaderboardEntries.map((entry, index) => [
      String(entry.login || entry.name || "").toLowerCase(),
      index + 1
    ])
  );
  const hadPrevious = state.leaderboardEntries.length > 0;
  const entries = Array.isArray(data?.entries) ? [...data.entries] : [];
  entries.sort((a, b) => Number(b.points || 0) - Number(a.points || 0));

  return {
    ...data,
    entries: entries.map((entry, index) => {
      const key = String(entry.login || entry.name || "").toLowerCase();
      const previousRank = previousRanks.get(key);
      const currentRank = index + 1;
      return {
        ...entry,
        rankDelta: previousRank ? previousRank - currentRank : 0,
        isNew: hadPrevious && !previousRank
      };
    })
  };
}





// YURA_CLOUD_FALLBACK_V57
const YURA_CLOUD_BASE = "https://yura-cloud.heiyeshi.workers.dev";
const LEADERBOARD_POLL_MS = 5 * 60 * 1000;
const LEADERBOARD_LAST_SYNC_KEY = "yura.leaderboard.lastSync.v57";
let leaderboardRevision = "";
let leaderboardMetadataLoaded = false;
let leaderboardMetadataByName = new Map();
let leaderboardFallbackData = null;

function formatLastSyncLabel(data) {
  const raw = String(data?.updatedAt || data?.generated_at_utc || "").trim();
  if (!raw) return "LAST SYNC";
  const stamp = new Date(raw);
  if (Number.isNaN(stamp.getTime())) return "LAST SYNC";
  return `LAST SYNC \u2022 ${stamp.toLocaleString("pl-PL", { dateStyle: "short", timeStyle: "short" })}`;
}

async function loadLeaderboardMetadata() {
  if (leaderboardMetadataLoaded) return;

  // Browser cache is a third safety net. The GitHub live-data snapshot remains the
  // cross-device fallback used when Cloud/D1 is unavailable.
  if (!leaderboardFallbackData) {
    try {
      const cached = window.localStorage.getItem(LEADERBOARD_LAST_SYNC_KEY);
      if (cached) leaderboardFallbackData = JSON.parse(cached);
    } catch {}
  }

  try {
    const response = await fetch(
      `https://raw.githubusercontent.com/its-hei/YURA-Network/live-data/leaderboard.json?t=${Date.now()}`,
      { cache: "no-store" }
    );
    if (!response.ok) return;
    const data = await response.json();
    leaderboardFallbackData = data;
    try { window.localStorage.setItem(LEADERBOARD_LAST_SYNC_KEY, JSON.stringify(data)); } catch {}
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    const metadata = new Map();
    for (const item of entries) {
      const value = {
        isVip: item?.isVip === true,
        isModerator: item?.isModerator === true,
        isManagedMonthlyVip: item?.isManagedMonthlyVip === true,
        isMonthlyVipExcluded: typeof item?.isMonthlyVipExcluded === "boolean" ? item.isMonthlyVipExcluded : null,
        monthlyVipEligible: typeof item?.monthlyVipEligible === "boolean" ? item.monthlyVipEligible : null
      };
      const nameKey = String(item?.name || "").trim().toLowerCase();
      const loginKey = String(item?.login || "").trim().toLowerCase();
      if (nameKey) metadata.set(nameKey, value);
      if (loginKey) metadata.set(loginKey, value);
    }
    leaderboardMetadataByName = metadata;
    leaderboardMetadataLoaded = true;
  } catch (error) {
    console.warn("Leaderboard metadata fallback unavailable:", error);
  }
}

function mergeLeaderboardMetadata(data) {
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  return {
    ...data,
    entries: entries.map(item => {
      const nameKey = String(item?.name || "").trim().toLowerCase();
      const loginKey = String(item?.login || "").trim().toLowerCase();
      const meta = leaderboardMetadataByName.get(loginKey) || leaderboardMetadataByName.get(nameKey) || {};
      return {
        ...item,
        isVip: item?.isVip === true || meta.isVip === true,
        isModerator: item?.isModerator === true || meta.isModerator === true,
        isManagedMonthlyVip: meta.isManagedMonthlyVip === true || item?.isManagedMonthlyVip === true,
        isMonthlyVipExcluded: typeof meta.isMonthlyVipExcluded === "boolean" ? meta.isMonthlyVipExcluded : item?.isMonthlyVipExcluded === true,
        monthlyVipEligible: typeof meta.monthlyVipEligible === "boolean" ? meta.monthlyVipEligible : item?.monthlyVipEligible === true
      };
    })
  };
}

async function getLeaderboardRevision() {
  const response = await fetch(`${YURA_CLOUD_BASE}/api/leaderboard-revision`, { cache: "no-store" });
  if (!response.ok) throw new Error(`revision HTTP ${response.status}`);
  const data = await response.json();
  return String(data?.revision || "");
}
// YURA_PUBLIC_BOT_FILTER_HELPER_V69
const PUBLIC_LEADERBOARD_BOT_LOGINS = new Set([
  "yuranetwork", "yuranetworkttv", "streamelements", "nightbot",
  "sery_bot", "serybot", "streamlabs", "moobot", "fossabot",
  "creatisbot", "botrix"
]);
function isPublicLeaderboardBot(item) {
  const login = String(item?.login || "").trim().replace(/^@/, "").toLowerCase();
  const name = String(item?.name || item?.display_name || "").trim().replace(/^@/, "").toLowerCase();
  return PUBLIC_LEADERBOARD_BOT_LOGINS.has(login) ||
    PUBLIC_LEADERBOARD_BOT_LOGINS.has(name) ||
    login.includes("botrix") || name.includes("botrix");
}
function filterPublicLeaderboardData(data) {
  const entries = Array.isArray(data?.entries) ? data.entries.filter(item => !isPublicLeaderboardBot(item)) : [];
  return { ...data, entries };
}

async function loadLeaderboard(force = false) {
  if (leaderboardBusy || document.hidden || activeView !== "leaderboard") return;
  leaderboardBusy = true;

  try {
    await loadLeaderboardMetadata();
    const revision = await getLeaderboardRevision();
    if (!force && leaderboardRevision && revision === leaderboardRevision) {
      leaderboardStatus.textContent = "LIVE DATA";
      leaderboardStatus.classList.add("is-live");
      return;
    }

    const response = await fetch(`${YURA_CLOUD_BASE}/api/leaderboard`, { cache: "no-store" });
    if (!response.ok) throw new Error(`leaderboard HTTP ${response.status}`);
    const cloudData = await response.json();
    const data = filterPublicLeaderboardData(mergeLeaderboardMetadata(cloudData));
    if ((!Array.isArray(data?.entries) || data.entries.length === 0) &&
        leaderboardFallbackData && Array.isArray(leaderboardFallbackData.entries) && leaderboardFallbackData.entries.length > 0) {
      leaderboardRevision = "";
      renderLeaderboard(filterPublicLeaderboardData(leaderboardFallbackData));
      leaderboardStatus.textContent = formatLastSyncLabel(leaderboardFallbackData);
      leaderboardStatus.classList.remove("is-live");
    } else {
      leaderboardRevision = String(data?.revision || revision || "");
      renderLeaderboard(data);
    }
  } catch (error) {
    // Cloud can be temporarily unavailable or quota-limited. Refresh the GitHub snapshot
    // here so SYNC NOW becomes visible without requiring a full page reload.
    leaderboardMetadataLoaded = false;
    await loadLeaderboardMetadata();
    if (leaderboardFallbackData && Array.isArray(leaderboardFallbackData.entries)) {
      leaderboardRevision = "";
      renderLeaderboard(filterPublicLeaderboardData(leaderboardFallbackData));
      leaderboardStatus.textContent = formatLastSyncLabel(leaderboardFallbackData);
      leaderboardStatus.classList.remove("is-live");
    } else {
      leaderboardStatus.textContent = "SYNC ERROR";
      leaderboardStatus.classList.remove("is-live");
    }
    console.error("Leaderboard cloud sync failed:", error);
  } finally {
    leaderboardBusy = false;
  }
}

function ensureLeaderboardRefreshButton() {
  if (!leaderboardStatus || document.getElementById("leaderboard-cloud-refresh")) return;
  const host = leaderboardStatus.parentElement;
  if (!host) return;

  const button = document.createElement("button");
  button.id = "leaderboard-cloud-refresh";
  button.type = "button";
  button.textContent = "ODĹšWIEĹ»";
  button.title = "Pobierz aktualny ranking z YURA Cloud teraz";
  button.style.marginLeft = "10px";
  button.style.padding = "5px 9px";
  button.style.fontSize = "10px";
  button.style.cursor = "pointer";
  button.addEventListener("click", () => loadLeaderboard(true));
  host.appendChild(button);
}

function startLeaderboardPolling() {
  stopLeaderboardPolling();
  loadLeaderboard(false);
  leaderboardTimer = window.setInterval(() => loadLeaderboard(false), LEADERBOARD_POLL_MS);
}

function stopLeaderboardPolling() {
  if (leaderboardTimer) {
    window.clearInterval(leaderboardTimer);
    leaderboardTimer = null;
  }
}

// YURA_CLOUD_VISIBILITY_RESUME
// Hidden tabs do not poll Cloud. Returning to the ranking performs one tiny revision check.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && activeView === "leaderboard") {
    loadLeaderboard(false);
  }
});

document.addEventListener("visibilitychange", () => {
  if (activeView !== "leaderboard") return;
  if (document.hidden) {
    stopLeaderboardPolling();
  } else {
    startLeaderboardPolling();
  }
});
function switchView(view) {
  // A hidden public schedule cannot be opened through an old nav link.
  if (view === "schedule" && yuraScheduleVisibilityLoaded &&
      yuraScheduleConfig.publicScheduleVisible === false) view = "about";
  activeView = view;

  viewButtons.forEach(button => {
    button.classList.toggle("active", button.dataset.view === view);
  });

  commandsView.hidden = view !== "commands";
  leaderboardView.hidden = view !== "leaderboard";
  aboutView.hidden = view !== "about";
  scheduleView.hidden = view !== "schedule" || !yuraScheduleVisibilityLoaded;
  if (statisticsView) statisticsView.hidden = view !== "statistics";
  if (view === "statistics") document.dispatchEvent(new CustomEvent("yura:statistics-open"));
  if (pokemonView) pokemonView.hidden = view !== "pokemon";
  if (view === "pokemon") document.dispatchEvent(new CustomEvent("yura:pokemon-open"));
  changelogView.hidden = view !== "changelog";
  streamMapView.hidden = view !== "streammap";

  if (view === "streammap") yuraOpenStreamMap();

  if (view === "leaderboard") {
    startLeaderboardPolling();
  } else {
    stopLeaderboardPolling();
  }
}

viewButtons.forEach(button => {
  button.addEventListener("click", event => {
    // Native links still support Ctrl/Cmd-click and opening in a new tab.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    switchView(button.dataset.view);
  });
});

leaderboardEligibilityToggle?.addEventListener("click", () => {
  state.leaderboardHidePrivileged = !state.leaderboardHidePrivileged;

  renderLeaderboard({
    updatedAt: state.leaderboardUpdatedAt,
    entries: state.leaderboardEntries
  });
});

leaderboardSearchInput?.addEventListener("input", event => {
  state.leaderboardQuery = event.target.value;
  renderLeaderboard({
    updatedAt: state.leaderboardUpdatedAt,
    entries: state.leaderboardEntries
  });
});


// ==============================
// CHANGELOG
// ==============================
function renderChangelog(items) {
  if (!changelogList) return;

  if (!Array.isArray(items) || !items.length) {
    changelogList.innerHTML = `
      <div class="changelog-loading">Brak wpisów w dzienniku zmian.</div>
    `;
    return;
  }

  changelogList.innerHTML = items.map((entry, index) => `
    <article class="changelog-card ${index === 0 ? "latest" : ""}">
      <div class="changelog-rail">
        <span class="changelog-node"></span>
      </div>
      <div class="changelog-content">
        <div class="changelog-header">
          <div>
            <span class="changelog-version">${esc(entry.version || "")}</span>
            ${index === 0 ? '<span class="changelog-latest">LATEST</span>' : ""}
          </div>
          <time>${esc(entry.date || "")}</time>
        </div>
        <h2>${esc(entry.title || "")}</h2>
        <ul>
          ${(entry.items || []).map(item => `<li>${esc(item)}</li>`).join("")}
        </ul>
      </div>
    </article>
  `).join("");
}

fetch("./changelog.json?v=24", { cache: "no-store" })
  .then(response => {
    if (!response.ok) {
      throw new Error("Nie udało się pobrać changelog.json");
    }
    return response.json();
  })
  .then(renderChangelog)
  .catch(error => {
    if (changelogList) {
      changelogList.innerHTML = `
        <div class="changelog-loading">Błąd ładowania changelogu: ${esc(error.message)}</div>
      `;
    }
  });

// YURA_PUBLIC_BOT_FILTER_V69

// YURA_LIVE_SCHEDULE_V78
const YURA_SCHEDULE_TIME_ZONE = "Europe/Warsaw";
const YURA_SCHEDULE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const YURA_SCHEDULE_DAY_MS = 24 * 60 * 60 * 1000;
const YURA_SCHEDULE_DAY_NAMES = ["PON", "WT", "\u015AR", "CZW", "PT", "SOB", "ND"];
const YURA_SCHEDULE_DEFAULT_CONFIG = {
  schemaVersion: 1,
  timeZone: "Europe/Warsaw",
  anchorMonday: "2026-09-28",
  anchorShift: "RANO",
  shiftCycle: ["RANO", "NOCKA", "POPO"],
  defaultCategory: "FFXIV",
  ranoStart: "17:00",
  ranoEnd: "20:00",
  nockaStart: "17:00",
  nockaEnd: "20:00",
  popoStart: "09:00",
  popoEnd: "12:00",
  saturdayStart: "16:00",
  saturdayEnd: "22:00",
  sundayStart: "16:00",
  sundayEnd: "20:00",
  publicLayout: "MODERN",
  publicScheduleVisible: true, // Existing published schedules stay visible by default.
  weeklyRules: {
    "0": { enabled: true, category: "FFXIV" },
    "1": { enabled: true, category: "FFXIV" },
    "2": { enabled: true, category: "FFXIV" },
    "3": { enabled: false, category: "FFXIV" },
    "4": { enabled: true, category: "FFXIV" },
    "5": { enabled: true, category: "FFXIV" },
    "6": { enabled: true, category: "FFXIV" }
  },
  categoryArts: { FFXIV: "", TIBIA: "", MMO: "", RPG: "", VARIETY: "" },
  overrides: {}
};
let yuraScheduleConfig = YURA_SCHEDULE_DEFAULT_CONFIG;
let yuraScheduleTimer = null;
let yuraScheduleVisibilityLoaded = false;

// Route-navigation.js also checks this, so direct /grafik and legacy links
// cannot bypass the visibility choice after network-config.json is loaded.
window.yuraSchedulePublicIsVisible = () =>
  !yuraScheduleVisibilityLoaded ? null : yuraScheduleConfig.publicScheduleVisible !== false;

function yuraScheduleApplyVisibility() {
  const visible = yuraScheduleConfig.publicScheduleVisible !== false;
  document.querySelectorAll('.top-navigation [data-view="schedule"]').forEach(link => {
    link.hidden = !visible;
    link.style.display = visible ? "" : "none";
    link.setAttribute("aria-hidden", visible ? "false" : "true");
  });
  if (!visible) {
    // Remove any previously rendered dates when an already-open tab sees a hide.
    scheduleView.replaceChildren();
    scheduleView.hidden = true;
    if (activeView === "schedule") switchView("about");
  } else if (activeView === "schedule") {
    scheduleView.hidden = false;
  }
  document.dispatchEvent(new CustomEvent("yura:schedule-visibility", { detail: { visible } }));
}

function yuraSchedulePositiveMod(value, modulo) {
  return ((value % modulo) + modulo) % modulo;
}

function yuraScheduleEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function yuraScheduleNormalizeConfig(raw) {
  const base = YURA_SCHEDULE_DEFAULT_CONFIG;
  const cfg = raw && typeof raw === "object" ? raw : {};
  return {
    ...base,
    ...cfg,
    publicLayout: (() => { const x = String(cfg.publicLayout || base.publicLayout).trim().toUpperCase(); return ["CLASSIC","MODERN","SLIM"].includes(x) ? x : "MODERN"; })(),
    shiftCycle: Array.isArray(cfg.shiftCycle) && cfg.shiftCycle.length ? cfg.shiftCycle : base.shiftCycle,
    weeklyRules: { ...base.weeklyRules, ...(cfg.weeklyRules || {}) },
    categoryArts: { ...base.categoryArts, ...(cfg.categoryArts || {}) },
    overrides: cfg.overrides && typeof cfg.overrides === "object" ? cfg.overrides : {}
  };
}

async function yuraScheduleLoadConfig() {
  try {
    const response = await fetch(`network-config.json?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    yuraScheduleConfig = yuraScheduleNormalizeConfig(await response.json());
  } catch (error) {
    yuraScheduleConfig = yuraScheduleNormalizeConfig(yuraScheduleConfig);
    console.warn("YURA Network schedule config unavailable; using local defaults.", error);
  }
  yuraScheduleVisibilityLoaded = true;
  yuraScheduleApplyVisibility();
  if (yuraScheduleConfig.publicScheduleVisible !== false)
    renderYuraLiveSchedule();
  yuraApplyPageTexts();
  yuraApplyAboutContent();
}
function yuraApplyAboutContent() {
  const texts=yuraScheduleConfig.pageTexts||{};
  const host=document.querySelector('#aboutView .about-copy');
  if(host && typeof texts['about.body']==='string'){
    host.replaceChildren(...texts['about.body'].split(/\n\s*\n/).filter(x=>x.trim()).map(x=>{
      const p=document.createElement('p');p.textContent=x.trim();return p;
    }));
  }
  for(const [key,selector] of [['about.twitch','#aboutTwitchLink'],['about.discord','#aboutDiscordLink']]){
    const a=document.querySelector(selector),raw=texts[key];if(!a||typeof raw!=='string')continue;
    try{const u=new URL(raw);if(!['https:','http:'].includes(u.protocol))continue;
      a.href=u.href;a.querySelector('strong').textContent=u.href.replace(/^https?:\/\//,'').replace(/\/$/,'');
    }catch{}
  }
}

function yuraApplyPageTexts() {
  const texts = yuraScheduleConfig.pageTexts || {};
  for (const key of ["leaderboard", "pokemon", "statistics"]) {
    const host = document.getElementById(key + "View");
    if (!host) continue;
    for (const [field, selector] of [["title", ".hero h1"], ["subtitle", ".hero p"]]) {
      const node = host.querySelector(selector);
      const value = texts[key + "." + field];
      if (node && typeof value === "string" && node.textContent !== value) node.textContent = value;
    }
  }
}

function yuraScheduleWarsawNowParts() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: YURA_SCHEDULE_TIME_ZONE,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    year: Number(map.year), month: Number(map.month), day: Number(map.day),
    hour: Number(map.hour), minute: Number(map.minute),
    dateKey: `${map.year}-${map.month}-${map.day}`
  };
}

function yuraScheduleDateKey(utcMs) {
  const d = new Date(utcMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function yuraScheduleMondayUtc(year, month, day) {
  const utc = Date.UTC(year, month - 1, day);
  const weekday = new Date(utc).getUTCDay();
  return utc - ((weekday + 6) % 7) * YURA_SCHEDULE_DAY_MS;
}

function yuraScheduleAnchorUtc() {
  const raw = String(yuraScheduleConfig.anchorMonday || "2026-09-28");
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : Date.UTC(2026, 8, 28);
}

function yuraScheduleShiftForMonday(mondayUtc) {
  const cycle = Array.isArray(yuraScheduleConfig.shiftCycle) && yuraScheduleConfig.shiftCycle.length
    ? yuraScheduleConfig.shiftCycle.map(x => String(x).toUpperCase())
    : ["RANO", "NOCKA", "POPO"];
  const weeks = Math.round((mondayUtc - yuraScheduleAnchorUtc()) / YURA_SCHEDULE_WEEK_MS);
  return cycle[yuraSchedulePositiveMod(weeks, cycle.length)];
}

function yuraScheduleMinutes(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function yuraScheduleFormatMinutes(total) {
  if (total == null) return "?";
  total = ((total % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function yuraScheduleAutomaticWindow(dayIndex, shift, allowThursday = false) {
  if (dayIndex === 3 && !allowThursday) return { start: null, end: null, label: "OFF", isOff: true };

  let startText;
  let endText;
  if (dayIndex === 5) {
    startText = yuraScheduleConfig.saturdayStart || "16:00";
    endText = yuraScheduleConfig.saturdayEnd || "22:00";
  } else if (dayIndex === 6) {
    startText = yuraScheduleConfig.sundayStart || "16:00";
    endText = yuraScheduleConfig.sundayEnd || "20:00";
  } else if (shift === "POPO") {
    startText = yuraScheduleConfig.popoStart || "09:00";
    endText = yuraScheduleConfig.popoEnd || "12:00";
  } else if (shift === "NOCKA") {
    startText = yuraScheduleConfig.nockaStart || "17:00";
    endText = yuraScheduleConfig.nockaEnd || "20:00";
  } else {
    startText = yuraScheduleConfig.ranoStart || "17:00";
    endText = yuraScheduleConfig.ranoEnd || "20:00";
  }

  const start = yuraScheduleMinutes(startText);
  const end = yuraScheduleMinutes(endText);
  const safeStart = start == null ? 17 * 60 : start;
  const safeEnd = end == null ? 20 * 60 : end;
  return { start: safeStart, end: safeEnd, label: `${yuraScheduleFormatMinutes(safeStart)}\u2013${yuraScheduleFormatMinutes(safeEnd)}`, isOff: false };
}

function yuraScheduleArtForCategory(category) {
  const wanted = String(category || "").trim().toLowerCase();
  const entries = Object.entries(yuraScheduleConfig.categoryArts || {});
  const match = entries.find(([key]) => String(key).trim().toLowerCase() === wanted);
  return match ? String(match[1] || "").trim() : "";
}

function yuraScheduleResolveDay(dayUtc, dayIndex, shift) {
  const key = yuraScheduleDateKey(dayUtc);
  const weekly = yuraScheduleConfig.weeklyRules?.[String(dayIndex)] || { enabled: dayIndex !== 3, category: yuraScheduleConfig.defaultCategory || "STREAM" };
  const override = yuraScheduleConfig.overrides?.[key] || {};
  let enabled = weekly.enabled !== false;
  let window = yuraScheduleAutomaticWindow(dayIndex, shift, dayIndex === 3 && enabled);
  if (window.isOff) enabled = false;

  if (override.enabled === true) {
    enabled = true;
    if (window.isOff) window = yuraScheduleAutomaticWindow(dayIndex, shift, true);
  } else if (override.enabled === false) {
    enabled = false;
  }

  let start = yuraScheduleMinutes(override.start);
  let end = yuraScheduleMinutes(override.end);
  if (start == null) start = window.start;
  const openEnded = override.openEnded === true;
  if (openEnded) end = null;
  else if (end == null) end = window.end;
  if (start != null && end != null && end < start) end += 1440;
  if (!enabled || start == null || (!openEnded && (end == null || end === start))) {
    enabled = false;
    start = null;
    end = null;
  }

  const category = String(override.category || weekly.category || yuraScheduleConfig.defaultCategory || "STREAM").trim() || "STREAM";
  const artUrl = enabled ? String(override.artUrl || yuraScheduleArtForCategory(category) || "").trim() : "";
  return {
    key, enabled, start, end, openEnded,
    label: enabled ? `${yuraScheduleFormatMinutes(start)}\u2013${yuraScheduleFormatMinutes(end)}` : "OFF",
    category,
    artUrl,
    special: override.special === true,
    note: String(override.note || "").trim(),
    overridden: Object.keys(override).length > 0
  };
}

function yuraScheduleFormatShortDate(utcMs) {
  const d = new Date(utcMs);
  return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function yuraScheduleFormatLongDate(utcMs) {
  const d = new Date(utcMs);
  return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
}

function yuraScheduleBuildDays(now) {
  const todayUtc = Date.UTC(now.year, now.month - 1, now.day);
  const days = [];
  for (let offset = 0; offset < 25; offset++) {
    const dayUtc = todayUtc + offset * YURA_SCHEDULE_DAY_MS;
    const jsDay = new Date(dayUtc).getUTCDay();
    const dayIndex = (jsDay + 6) % 7;
    const mondayUtc = dayUtc - dayIndex * YURA_SCHEDULE_DAY_MS;
    const shift = yuraScheduleShiftForMonday(mondayUtc);
    days.push({ dayUtc, dayIndex, shift, offset, ...yuraScheduleResolveDay(dayUtc, dayIndex, shift) });
  }
  return days;
}

// The interval can cross midnight; use yesterday only while its known end is still ahead.
function yuraScheduleNextDay(days, now) {
  const minutes = now.hour * 60 + now.minute;
  const yesterday = Date.UTC(now.year, now.month - 1, now.day) - YURA_SCHEDULE_DAY_MS;
  const dayIndex = (new Date(yesterday).getUTCDay() + 6) % 7;
  const shift = yuraScheduleShiftForMonday(yesterday - dayIndex * YURA_SCHEDULE_DAY_MS);
  const previous = yuraScheduleResolveDay(yesterday, dayIndex, shift);
  if (previous.enabled && previous.end != null && previous.end > 1440 + minutes)
    return { ...previous, dayIndex, offset: -1 };
  return days.find(day => day.enabled && (day.offset > 0 || minutes < (day.end ?? day.start)));
}

function yuraScheduleEnsureStyles(layout) {
  const wanted = String(layout || "MODERN").trim().toUpperCase();
  const selected = ["CLASSIC","MODERN","SLIM"].includes(wanted) ? wanted : "MODERN";
  let style = document.getElementById("yura-live-schedule-styles-v119");
  if (!style) {
    style = document.createElement("style");
    style.id = "yura-live-schedule-styles-v119";
    document.head.appendChild(style);
  }
  if (style.dataset.layout === selected) return;
  style.dataset.layout = selected;
  style.textContent = selected === "CLASSIC" ? `
    .schedule-calendar-summary{margin-top:14px;padding:0;border:1px solid var(--line);border-radius:11px;background:linear-gradient(90deg,#0d1218,#0a0e13);display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:stretch;overflow:hidden;box-shadow:var(--shadow)}
    .schedule-calendar-summary-main{padding:13px 15px;display:flex;align-items:center;gap:12px;min-width:0}.schedule-calendar-summary-dot{width:10px;height:10px;border-radius:50%;background:var(--green);box-shadow:0 0 12px rgba(73,215,154,.55);flex:0 0 auto}.schedule-calendar-summary strong{font-size:12px;color:#e9eef5}.schedule-calendar-summary .schedule-live-next{font-size:14px;margin-left:8px}.schedule-calendar-config{display:flex;align-items:center;padding:0 15px;border-left:1px solid var(--line);color:#7f8b98;font:8px Consolas,monospace;white-space:nowrap}
    .schedule-calendar-head{display:flex;justify-content:space-between;align-items:end;gap:18px;margin:18px 0 9px}.schedule-calendar-head span{color:#697583;font-size:8px;font-weight:900;letter-spacing:.14em}.schedule-calendar-head strong{display:block;color:#e7edf4;font-size:13px;margin-top:4px}.schedule-calendar-head .schedule-calendar-hint{text-align:right;font:8px Consolas,monospace;color:#596675}
    .schedule-calendar-weeks{display:grid;gap:12px}.schedule-calendar-week{border:1px solid var(--line);border-radius:12px;background:linear-gradient(180deg,#0b1016,#090d12);box-shadow:var(--shadow);overflow:hidden}.schedule-calendar-week summary{list-style:none;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 14px}.schedule-calendar-week summary::-webkit-details-marker{display:none}.schedule-calendar-week summary:hover{background:rgba(255,255,255,.02)}.schedule-calendar-week[open] summary{border-bottom:1px solid var(--line)}
    .schedule-calendar-week-title{display:grid;gap:3px;min-width:0}.schedule-calendar-week-title span{color:#697583;font-size:8px;font-weight:900;letter-spacing:.14em}.schedule-calendar-week-title strong{display:block;color:#edf2f7;font-size:13px}.schedule-calendar-week-title em{font-style:normal;color:#92a0ae;font-size:9px}.schedule-calendar-week-toggle{display:inline-flex;align-items:center;gap:9px;color:#9ba8b5;font:8px Consolas,monospace;text-transform:uppercase;letter-spacing:.08em}.schedule-calendar-week-toggle::before{content:"\u25B8";font-size:11px;line-height:1;transition:transform .15s ease}.schedule-calendar-week[open] .schedule-calendar-week-toggle::before{transform:rotate(90deg)}
    .schedule-calendar-week-body{padding:12px 14px 14px}.schedule-calendar-weekdays{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:7px;margin-bottom:7px}.schedule-calendar-weekday{padding:7px 10px;border:1px solid var(--line);border-radius:8px;background:#0b0f14;text-align:center;color:#aab3bd;font-size:9px;font-weight:900;letter-spacing:.08em}.schedule-calendar-weekday:first-child{color:#f1f4f8}.schedule-calendar-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:7px}
    .schedule-calendar-card{position:relative;min-height:166px;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#0d1116;isolation:isolate;box-shadow:0 5px 18px rgba(0,0,0,.13);transition:transform .14s,border-color .14s,box-shadow .14s}.schedule-calendar-card:hover{transform:translateY(-1px);border-color:#394553}.schedule-calendar-card.has-art{background-size:cover;background-position:center}.schedule-calendar-card.has-art::before{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(5,8,12,.08) 5%,rgba(5,8,12,.18) 37%,rgba(5,8,12,.90) 78%,rgba(5,8,12,.98) 100%);z-index:0}.schedule-calendar-card.off{background:radial-gradient(circle at 50% 35%,rgba(48,58,70,.10),transparent 38%),#090c10}.schedule-calendar-card.today{border-color:rgba(73,215,154,.76);box-shadow:0 0 0 1px rgba(73,215,154,.11),0 8px 24px rgba(0,0,0,.20)}.schedule-calendar-card.live-now{border-color:rgba(73,215,154,.95);box-shadow:0 0 18px rgba(73,215,154,.12),0 8px 24px rgba(0,0,0,.22)}.schedule-calendar-card.near{border-top-color:rgba(242,140,24,.48)}
    .schedule-calendar-card-inner{position:relative;z-index:1;height:100%;min-height:166px;padding:10px 11px;display:flex;flex-direction:column}.schedule-calendar-card-top{display:flex;justify-content:space-between;gap:6px;align-items:flex-start}.schedule-calendar-day{font-size:12px;font-weight:900;letter-spacing:.05em;color:#f0f4f8;text-shadow:0 1px 5px #000}.schedule-calendar-date{font:8px Consolas,monospace;color:#c0c8d1;text-shadow:0 1px 4px #000}.schedule-calendar-card-bottom{margin-top:auto;display:grid;gap:4px}.schedule-calendar-category{font-size:16px;font-weight:850;color:#fff;text-shadow:0 1px 5px #000;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.schedule-calendar-time{font:11px Consolas,monospace;font-weight:850;color:var(--accent)}.schedule-calendar-note{font-size:8px;line-height:1.28;color:#cbd3dd;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.schedule-calendar-badge{display:inline-flex;width:max-content;max-width:100%;padding:3px 6px;border:1px solid rgba(242,140,24,.42);border-radius:999px;background:rgba(7,10,14,.76);color:var(--accent);font-size:7px;font-weight:900;letter-spacing:.07em}.schedule-calendar-badge.live{color:var(--green);border-color:rgba(73,215,154,.55)}.schedule-calendar-badge.weekend{color:#b9c3cf;border-color:#45515f}.schedule-calendar-off-center{margin:auto;display:grid;justify-items:center;gap:6px;text-align:center}.schedule-calendar-off-center strong{font-size:23px;color:#98a3b0;letter-spacing:.03em}.schedule-calendar-off-center span{font-size:9px;color:#687584}
    .schedule-calendar-range{color:#6d7987;font-size:8px;margin-top:8px}.schedule-calendar-range strong{color:#9ca7b3}.schedule-live-now{color:var(--green)!important}
    @media(max-width:900px){.schedule-calendar-summary{grid-template-columns:1fr}.schedule-calendar-config{border-left:0;border-top:1px solid var(--line);padding:9px 15px}.schedule-calendar-head{align-items:flex-start;flex-direction:column}.schedule-calendar-head .schedule-calendar-hint{text-align:left}.schedule-calendar-week summary{align-items:flex-start;flex-direction:column}.schedule-calendar-week-toggle{align-self:flex-end}.schedule-calendar-grid,.schedule-calendar-weekdays{grid-template-columns:repeat(2,minmax(0,1fr))}.schedule-calendar-card{min-height:152px}.schedule-calendar-card-inner{min-height:152px}}
  ` : `
    .schedule-showcase{position:relative;isolation:isolate;margin-top:2px;padding:22px;border:1px solid rgba(75,112,150,.28);border-radius:18px;background:radial-gradient(circle at 88% 0%,rgba(51,145,255,.10),transparent 31%),radial-gradient(circle at 4% 100%,rgba(242,140,24,.10),transparent 30%),linear-gradient(180deg,rgba(10,15,22,.985),rgba(7,10,15,.995));box-shadow:0 24px 70px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.025);overflow:hidden}
    .schedule-showcase::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;background:linear-gradient(90deg,rgba(53,148,255,.24),rgba(53,148,255,0) 24%,rgba(242,140,24,0) 72%,rgba(242,140,24,.22));height:2px;opacity:.9}
    .schedule-showcase .hero{margin:0;padding:0 0 18px;border-bottom:1px solid rgba(79,111,145,.20)}
    .schedule-showcase .hero h1{letter-spacing:-.035em}.schedule-showcase .hero p{max-width:720px}
    .schedule-showcase .status-chip{border-color:rgba(56,151,255,.52);background:linear-gradient(90deg,rgba(38,124,219,.15),rgba(242,140,24,.10));color:#78baff;box-shadow:inset 0 0 0 1px rgba(255,255,255,.02),0 0 18px rgba(54,147,255,.06)}
    .schedule-calendar-summary{margin-top:18px;padding:0;border:1px solid rgba(68,109,151,.30);border-radius:12px;background:linear-gradient(90deg,rgba(12,21,31,.97),rgba(12,16,22,.98) 62%,rgba(24,17,10,.96));display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:stretch;overflow:hidden;box-shadow:0 10px 28px rgba(0,0,0,.18),inset 0 1px 0 rgba(255,255,255,.022)}
    .schedule-calendar-summary-main{padding:14px 17px;display:flex;align-items:center;gap:12px;min-width:0}.schedule-calendar-summary-dot{width:9px;height:9px;border-radius:50%;background:#3c9cff;box-shadow:0 0 14px rgba(60,156,255,.72);flex:0 0 auto}.schedule-calendar-summary strong{font-size:11px;color:#dfeaf6;letter-spacing:.04em}.schedule-calendar-summary .schedule-live-next{font-size:14px;margin-left:8px;color:#fff}.schedule-calendar-config{display:flex;align-items:center;padding:0 16px;border-left:1px solid rgba(84,111,139,.20);color:#73879b;font:8px Consolas,monospace;white-space:nowrap}
    .schedule-calendar-head{display:flex;justify-content:space-between;align-items:end;gap:18px;margin:20px 0 10px}.schedule-calendar-head span{color:#70869b;font-size:8px;font-weight:900;letter-spacing:.16em}.schedule-calendar-head strong{display:block;color:#edf4fb;font-size:13px;margin-top:4px}.schedule-calendar-head .schedule-calendar-hint{text-align:right;font:8px Consolas,monospace;color:#61778e}
    .schedule-calendar-weeks{display:grid;gap:12px}.schedule-calendar-week{border:1px solid rgba(69,101,133,.24);border-radius:14px;background:linear-gradient(180deg,rgba(10,15,21,.99),rgba(7,11,16,.995));box-shadow:0 12px 30px rgba(0,0,0,.16),inset 0 1px 0 rgba(255,255,255,.018);overflow:hidden;transition:border-color .16s ease,box-shadow .16s ease}.schedule-calendar-week:hover{border-color:rgba(74,135,195,.38)}.schedule-calendar-week.featured{border-color:rgba(66,137,205,.38);box-shadow:0 16px 42px rgba(0,0,0,.20),inset 0 1px 0 rgba(255,255,255,.024)}
    .schedule-calendar-week summary{list-style:none;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:13px 16px}.schedule-calendar-week summary::-webkit-details-marker{display:none}.schedule-calendar-week summary:hover{background:rgba(61,148,239,.025)}.schedule-calendar-week[open] summary{border-bottom:1px solid rgba(76,106,136,.20)}
    .schedule-calendar-week-title{display:grid;gap:3px;min-width:0}.schedule-calendar-week-title span{color:#6e86a0;font-size:8px;font-weight:900;letter-spacing:.16em}.schedule-calendar-week-title strong{display:block;color:#f0f5fb;font-size:13px}.schedule-calendar-week-title em{font-style:normal;color:#8597a8;font-size:9px}.schedule-calendar-week-toggle{display:inline-flex;align-items:center;gap:9px;color:#7ea8d1;font:8px Consolas,monospace;text-transform:uppercase;letter-spacing:.09em}.schedule-calendar-week-toggle::before{content:"\\25B8";font-size:11px;line-height:1;transition:transform .15s ease}.schedule-calendar-week[open] .schedule-calendar-week-toggle::before{transform:rotate(90deg)}
    .schedule-calendar-week-body{padding:16px 18px 18px}.schedule-calendar-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px}
    .schedule-calendar-card{--cat:#4f9cff;position:relative;min-width:0;border:1px solid rgba(242,140,24,.36);border-radius:13px;background:linear-gradient(180deg,#0e141c,#090e14);padding:10px;display:grid;grid-template-rows:auto 136px minmax(94px,auto);gap:9px;box-shadow:0 10px 26px rgba(0,0,0,.24),inset 0 1px 0 rgba(255,255,255,.024);transition:transform .15s ease,border-color .15s ease,box-shadow .15s ease;overflow:hidden}.schedule-calendar-card::before{content:"";position:absolute;inset:0;z-index:4;pointer-events:none;border-radius:13px;background:linear-gradient(#f28c18,#f28c18) left top/28px 2px no-repeat,linear-gradient(#f28c18,#f28c18) right top/28px 2px no-repeat,linear-gradient(#f28c18,#f28c18) left bottom/28px 2px no-repeat,linear-gradient(#f28c18,#f28c18) right bottom/28px 2px no-repeat,linear-gradient(#f28c18,#f28c18) left top/2px 22px no-repeat,linear-gradient(#f28c18,#f28c18) right top/2px 22px no-repeat,linear-gradient(#f28c18,#f28c18) left bottom/2px 22px no-repeat,linear-gradient(#f28c18,#f28c18) right bottom/2px 22px no-repeat;opacity:.70}.schedule-calendar-card::after{content:"";position:absolute;left:28px;right:28px;bottom:0;height:2px;background:linear-gradient(90deg,rgba(242,140,24,.12),rgba(242,140,24,.78) 50%,rgba(242,140,24,.12));opacity:.55}.schedule-calendar-card:hover{transform:translateY(-2px);border-color:rgba(242,140,24,.66);box-shadow:0 14px 34px rgba(0,0,0,.28),0 0 20px rgba(242,140,24,.07)}.schedule-calendar-card.near{border-top-color:rgba(242,140,24,.58)}
    .schedule-calendar-card.today{border-color:rgba(242,140,24,.66);box-shadow:0 0 0 1px rgba(242,140,24,.08),0 14px 32px rgba(0,0,0,.27)}.schedule-calendar-card.today::after{background:linear-gradient(90deg,rgba(242,140,24,.12),rgba(242,140,24,.88) 50%,rgba(242,140,24,.12));opacity:.78}.schedule-calendar-card.live-now{border:2px solid #49d79a;box-shadow:0 0 0 1px rgba(73,215,154,.18),0 0 30px rgba(73,215,154,.18),0 15px 34px rgba(0,0,0,.30)}.schedule-calendar-card.live-now::before{opacity:1;background:linear-gradient(#49d79a,#49d79a) left top/28px 2px no-repeat,linear-gradient(#49d79a,#49d79a) right top/28px 2px no-repeat,linear-gradient(#49d79a,#49d79a) left bottom/28px 2px no-repeat,linear-gradient(#49d79a,#49d79a) right bottom/28px 2px no-repeat,linear-gradient(#49d79a,#49d79a) left top/2px 22px no-repeat,linear-gradient(#49d79a,#49d79a) right top/2px 22px no-repeat,linear-gradient(#49d79a,#49d79a) left bottom/2px 22px no-repeat,linear-gradient(#49d79a,#49d79a) right bottom/2px 22px no-repeat}.schedule-calendar-card.live-now::after{background:linear-gradient(90deg,rgba(73,215,154,.12),#49d79a 50%,rgba(73,215,154,.12));opacity:.92}.schedule-calendar-live-frame{position:static;z-index:6;display:inline-flex;align-items:center;justify-content:center;width:max-content;margin:0 auto 3px;padding:3px 10px;border:1px solid #49d79a;border-radius:999px;background:linear-gradient(180deg,#123c2d,#0b271d);color:#8ff0c5;font:8px Consolas,monospace;font-weight:950;line-height:1;letter-spacing:.14em;box-shadow:0 4px 14px rgba(73,215,154,.16)}.schedule-calendar-card.off{grid-template-rows:auto 1fr;background:radial-gradient(circle at 50% 45%,rgba(64,90,117,.08),transparent 38%),linear-gradient(180deg,#0b1118,#080c11);border-color:rgba(242,140,24,.22)}
    .schedule-calendar-card-top{display:flex;flex-direction:column;justify-content:center;align-items:center;gap:1px;min-height:32px}.schedule-calendar-day{font-size:12px;font-weight:900;letter-spacing:.06em;color:#f4f7fb}.schedule-calendar-date{font:8px Consolas,monospace;color:#8797a8}.schedule-calendar-art{position:relative;border:1px solid rgba(75,103,132,.34);border-radius:8px;background:linear-gradient(135deg,#141d27,#0b1118);background-size:cover;background-position:center;overflow:hidden;box-shadow:inset 0 0 0 1px rgba(255,255,255,.012)}.schedule-calendar-art::after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(4,7,10,.01),rgba(4,7,10,.08) 55%,rgba(4,7,10,.36));pointer-events:none}
    .schedule-calendar-card-bottom{display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:5px;min-width:0;text-align:center}.schedule-calendar-time{display:grid;justify-items:center;gap:0;font-family:Consolas,monospace;color:#eaf2fb;line-height:1}.schedule-calendar-time strong{display:flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap;font-size:15px;font-weight:950;color:#fff}.schedule-calendar-time-sep{color:#91a0af;font-weight:800}.schedule-calendar-category{display:inline-flex;max-width:100%;padding:5px 10px;border:1px solid color-mix(in srgb,var(--cat) 70%,#fff 0%);border-radius:7px;background:linear-gradient(180deg,color-mix(in srgb,var(--cat) 92%,#fff 2%),color-mix(in srgb,var(--cat) 78%,#05080c 22%));color:#06101a;font-size:8px;font-weight:950;line-height:1;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 5px 14px color-mix(in srgb,var(--cat) 18%,transparent)}.schedule-calendar-note{font-size:8px;line-height:1.25;color:#8495a6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}.schedule-calendar-badge{display:inline-flex;width:max-content;max-width:100%;padding:3px 7px;border:1px solid rgba(242,140,24,.52);border-radius:999px;background:rgba(30,17,5,.72);color:#ffab49;font-size:7px;font-weight:950;letter-spacing:.08em}.schedule-calendar-badge.live{color:#8ff0c5;border-color:rgba(73,215,154,.66);background:rgba(10,48,34,.78)}.schedule-calendar-badge.weekend{color:#9eacba;border-color:#46586c;background:rgba(13,18,25,.78)}
    .schedule-calendar-off-center{margin:auto;display:grid;justify-items:center;gap:5px;text-align:center}.schedule-calendar-off-center::before{content:"\\263E";font-size:28px;color:#617488;line-height:1}.schedule-calendar-off-center strong{font-size:22px;color:#96a4b2;letter-spacing:.03em}.schedule-calendar-off-center span{font-size:9px;color:#627182}.schedule-live-now{color:#79e8b8!important}
    .schedule-calendar-range{color:#60758a;font-size:8px;margin-top:10px;text-align:right}.schedule-calendar-range strong{color:#91a8be}
    @media(max-width:1120px){.schedule-calendar-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
    @media(max-width:900px){.schedule-showcase{padding:16px;border-radius:15px}.schedule-calendar-summary{grid-template-columns:1fr}.schedule-calendar-config{border-left:0;border-top:1px solid rgba(75,103,132,.24);padding:9px 15px}.schedule-calendar-head{align-items:flex-start;flex-direction:column}.schedule-calendar-head .schedule-calendar-hint{text-align:left}.schedule-calendar-week summary{align-items:flex-start}.schedule-calendar-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
    @media(max-width:620px){.schedule-showcase{padding:12px}.schedule-calendar-grid{display:grid;grid-template-columns:1fr;gap:8px}.schedule-calendar-card{grid-template-columns:62px 76px minmax(0,1fr);grid-template-rows:auto;align-items:center;min-height:86px;padding:8px;gap:9px}.schedule-calendar-card-top{display:grid;justify-items:start;align-content:center;gap:2px;min-height:0}.schedule-calendar-art{height:62px}.schedule-calendar-card-bottom{align-items:flex-start;justify-content:center;text-align:left;gap:4px}.schedule-calendar-time{justify-items:start}.schedule-calendar-time strong{font-size:13px}.schedule-calendar-card.off{grid-template-columns:62px minmax(0,1fr);grid-template-rows:auto;min-height:80px}.schedule-calendar-card.off .schedule-calendar-off-center{grid-auto-flow:column;align-items:center;justify-content:start;margin:0;gap:8px}.schedule-calendar-card.off .schedule-calendar-off-center::before{font-size:20px}.schedule-calendar-card.off .schedule-calendar-off-center strong{font-size:16px}.schedule-calendar-week-body{padding:10px}.schedule-calendar-category{font-size:8px}.schedule-calendar-week-title em{display:none}}
  `;
  if (selected === "SLIM") {
    style.textContent += `
      .schedule-calendar-week-body{padding:16px 22px 18px}
      .schedule-calendar-grid{grid-template-columns:repeat(5,minmax(132px,154px));justify-content:space-between;gap:13px}
      .schedule-calendar-card{min-height:310px;padding:8px;grid-template-rows:auto 170px minmax(72px,auto);gap:7px;border-radius:14px}
      .schedule-calendar-card.off{min-height:310px;grid-template-rows:auto 1fr}
      .schedule-calendar-card-top{min-height:36px}
      .schedule-calendar-day{font-size:13px}.schedule-calendar-date{font-size:8px}
      .schedule-calendar-art{border-radius:9px}
      .schedule-calendar-card-bottom{gap:6px;justify-content:flex-start}
      .schedule-calendar-time strong{font-size:14px;gap:4px}
      .schedule-calendar-category{max-width:92%;padding:5px 8px}
      .schedule-calendar-badge{margin-top:0}
      @media(max-width:1120px){.schedule-calendar-grid{grid-template-columns:repeat(3,minmax(134px,156px));justify-content:center;gap:14px}}
      @media(max-width:900px){.schedule-calendar-grid{grid-template-columns:repeat(2,minmax(138px,160px));justify-content:center}}
      @media(max-width:620px){.schedule-calendar-week-body{padding:10px}.schedule-calendar-grid{grid-template-columns:1fr;gap:8px}.schedule-calendar-card{grid-template-columns:62px 76px minmax(0,1fr);grid-template-rows:auto;align-items:center;min-height:86px;padding:8px;gap:9px}.schedule-calendar-card.off{grid-template-columns:62px minmax(0,1fr);grid-template-rows:auto;min-height:80px}.schedule-calendar-art{height:62px}.schedule-calendar-card-top{min-height:0}.schedule-calendar-card-bottom{gap:4px}.schedule-calendar-time strong{font-size:13px}}
    `;
  }
  /* YURA SCHEDULE VISUAL UNIFICATION / 2026-10-27
     The live calendar is regenerated and its style tag is appended after
     styles.css, so these last rules keep MODERN and SLIM aligned with the
     public site's shared full-width design. */
  style.textContent += `
    #scheduleView .schedule-showcase{
      width:100%;min-width:0;margin:0;padding:0;border:0;border-radius:0;
      background:transparent;box-shadow:none;overflow:visible;
    }
    #scheduleView .schedule-showcase::before{display:none}
    #scheduleView .schedule-showcase > .hero{
      min-height:136px;margin:0;padding:0 0 24px;border:0;
      align-items:flex-start;gap:20px;
    }
    #scheduleView .schedule-showcase > .hero .eyebrow{
      display:flex;align-items:center;gap:10px;
      color:#abb5c3;font-size:11px;font-weight:700;
      letter-spacing:.13em;line-height:1.4;
    }
    #scheduleView .schedule-showcase > .hero .eyebrow::before{
      content:"";display:block;flex:0 0 23px;width:23px;height:2px;
      background:var(--accent);
    }
    #scheduleView .schedule-showcase .status-chip{
      border-color:rgba(242,140,24,.28);
      background:rgba(242,140,24,.08);
      color:var(--accent);box-shadow:none;
    }
    #scheduleView .schedule-showcase .schedule-calendar-summary{
      margin:0 0 28px;border:1px solid #2b343e;border-radius:13px;
      background:linear-gradient(140deg,#141b21,#0f141a);box-shadow:none;
    }
    #scheduleView .schedule-showcase .schedule-calendar-summary-dot{
      background:var(--accent);box-shadow:0 0 9px rgba(242,140,24,.2);
    }
    #scheduleView .schedule-showcase .schedule-calendar-head{
      margin:0 0 14px;
    }
    #scheduleView .schedule-showcase .schedule-calendar-week{
      border-color:#2b343e;border-radius:13px;
      background:#10161c;box-shadow:none;
    }
    #scheduleView .schedule-showcase .schedule-calendar-grid{
      display:grid;grid-template-columns:repeat(5,minmax(0,1fr));
      justify-content:stretch;align-items:stretch;gap:12px;
    }
    #scheduleView .schedule-showcase .schedule-calendar-card{
      box-sizing:border-box;width:100%;min-width:0;
      height:278px;min-height:278px;
      grid-template-columns:minmax(0,1fr);
      grid-template-rows:32px minmax(0,1fr) 80px;
      align-items:stretch;gap:8px;padding:10px;
      border-radius:13px;
    }
    #scheduleView .schedule-showcase .schedule-calendar-card.off{
      height:278px;min-height:278px;
      grid-template-columns:minmax(0,1fr);
      grid-template-rows:32px minmax(0,1fr);
    }
    #scheduleView .schedule-showcase .schedule-calendar-art{
      min-height:0;height:100%;min-width:0;
    }
    #scheduleView .schedule-showcase .schedule-calendar-card-bottom{
      min-height:0;justify-content:center;gap:5px;
    }
    #scheduleView .schedule-showcase .schedule-calendar-card-top{
      min-height:0;
    }
    #scheduleView .schedule-showcase .schedule-calendar-time strong{
      font-size:clamp(11px,1.15vw,15px);
    }
    @media(max-width:1120px){
      #scheduleView .schedule-showcase .schedule-calendar-grid{
        grid-template-columns:repeat(3,minmax(0,1fr));
      }
    }
    @media(max-width:900px){
      #scheduleView .schedule-showcase .schedule-calendar-grid{
        grid-template-columns:repeat(2,minmax(0,1fr));
      }
    }
    @media(max-width:620px){
      #scheduleView .schedule-showcase > .hero{
        min-height:116px;padding-bottom:20px;flex-wrap:wrap;
      }
      #scheduleView .schedule-showcase .schedule-calendar-grid{
        grid-template-columns:minmax(0,1fr);gap:9px;
      }
      #scheduleView .schedule-showcase .schedule-calendar-card{
        height:auto;min-height:96px;
        grid-template-columns:62px 76px minmax(0,1fr);
        grid-template-rows:auto;align-items:center;
        gap:9px;padding:9px;
      }
      #scheduleView .schedule-showcase .schedule-calendar-card.off{
        height:auto;min-height:90px;
        grid-template-columns:62px minmax(0,1fr);
        grid-template-rows:auto;
      }
      #scheduleView .schedule-showcase .schedule-calendar-art{
        height:62px;min-height:0;
      }
      #scheduleView .schedule-showcase .schedule-calendar-card-bottom{
        min-height:0;align-items:flex-start;text-align:left;
      }
      #scheduleView .schedule-showcase .schedule-calendar-time strong{
        font-size:13px;
      }
    }
  `;
  style.textContent += "/* YURA PUBLIC SCHEDULE COMPACT 2026-10-27: last-injected rules beat legacy MODERN and SLIM. */\n#scheduleView .schedule-showcase{width:100%;min-width:0;margin:0;padding:0;border:0;border-radius:0;background:transparent;box-shadow:none;overflow:visible}\n#scheduleView .schedule-showcase::before{display:none}\n#scheduleView .schedule-showcase > .hero{min-height:136px;display:flex;align-items:flex-start;margin:0;padding:0 0 22px;border:0}\n#scheduleView .schedule-showcase > .hero .eyebrow{font-size:11px;font-weight:750;color:#aab6c2;letter-spacing:.12em}\n#scheduleView .schedule-showcase > .hero h1{margin-top:10px}\n#scheduleView .schedule-showcase > .hero p{margin-top:8px;color:#a1adba;font-size:14px}\n#scheduleView .schedule-calendar-summary{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:82px;margin:0 0 25px;padding:0 18px;border:1px solid #2b343e;border-radius:12px;background:linear-gradient(130deg,#141b21,#0e141a);box-shadow:none}\n#scheduleView .schedule-calendar-summary-main{display:flex;align-items:center;gap:14px;min-width:0;padding:0}\n#scheduleView .schedule-calendar-summary-dot{flex:0 0 8px;width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 4px rgba(242,140,24,.09)}\n#scheduleView .schedule-next-copy{display:grid;gap:7px;min-width:0}\n#scheduleView .schedule-next-label{color:#91a0af;font-size:10px;letter-spacing:.075em;font-weight:850}\n#scheduleView .schedule-live-next{display:block;min-width:0;margin:0;color:#f4f6f8;font-size:17px;font-weight:850;letter-spacing:0;line-height:1.3;overflow-wrap:anywhere}\n#scheduleView .schedule-summary-tz{flex:0 0 auto;padding:7px 10px;border:1px solid #303b46;border-radius:7px;color:#adbac7;font-size:10px;font-weight:750;letter-spacing:.04em;white-space:nowrap}\n#scheduleView .schedule-calendar-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin:0 0 12px}\n#scheduleView .schedule-calendar-head span{color:#9aa8b7;font-size:10px;letter-spacing:.09em;font-weight:850}\n#scheduleView .schedule-calendar-head strong{display:block;margin-top:6px;color:#eff3f7;font-size:16px;letter-spacing:-.01em}\n#scheduleView .schedule-calendar-head .schedule-calendar-hint{padding:7px 11px;border:1px solid rgba(242,140,24,.35);border-radius:20px;color:#ffab48;font-size:10px;font-weight:850;white-space:nowrap}\n#scheduleView .schedule-calendar-weeks{display:grid;gap:10px}\n#scheduleView .schedule-calendar-week{min-width:0;overflow:hidden;border:1px solid #2c3741;border-radius:12px;background:#10161c;box-shadow:none;transition:border-color .16s}\n#scheduleView .schedule-calendar-week.featured{border-color:#35424e;box-shadow:none}\n#scheduleView .schedule-calendar-week:hover{border-color:#45525e}\n#scheduleView .schedule-calendar-week > summary{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:77px;padding:14px 19px;cursor:pointer;list-style:none}\n#scheduleView .schedule-calendar-week > summary::-webkit-details-marker{display:none}\n#scheduleView .schedule-calendar-week > summary:hover{background:rgba(255,255,255,.015)}\n#scheduleView .schedule-calendar-week[open] > summary{border-bottom:1px solid #2b353f}\n#scheduleView .schedule-calendar-week-title{display:grid;gap:5px;min-width:0}\n#scheduleView .schedule-calendar-week-title span{color:#ff9b31;font-size:10px;font-weight:850;letter-spacing:.065em}\n#scheduleView .schedule-calendar-week-title strong{font-size:14px;font-weight:850;color:#eff3f8}\n#scheduleView .schedule-calendar-week-title em{color:#98a7b5;font-size:11px;font-style:normal;letter-spacing:0}\n#scheduleView .schedule-calendar-week-toggle{display:inline-flex;align-items:center;gap:8px;flex:0 0 auto;color:#a8b5c1;font-size:11px;font-family:var(--font-ui);font-weight:800;letter-spacing:0;text-transform:none}\n#scheduleView .schedule-calendar-week-toggle::before{content:\"\";width:6px;height:6px;border:solid #ef982f;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);transition:transform .15s}\n#scheduleView .schedule-calendar-week[open] .schedule-calendar-week-toggle::before{transform:rotate(225deg)}\n#scheduleView .schedule-calendar-week-body{padding:15px 17px 17px}\n#scheduleView .schedule-calendar-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));align-items:stretch;justify-content:stretch;gap:10px}\n#scheduleView .schedule-calendar-card,#scheduleView .schedule-calendar-card.off{box-sizing:border-box;position:relative;display:flex;flex-direction:column;width:100%;min-width:0;height:auto;min-height:170px;gap:0;padding:13px 14px;overflow:hidden;border:1px solid #2b363f;border-radius:10px;background:linear-gradient(160deg,#171f26,#121920);box-shadow:none;transition:border-color .15s,background .15s}\n#scheduleView .schedule-calendar-card::before{content:none;display:none}\n#scheduleView .schedule-calendar-card::after{content:none;display:none}\n#scheduleView .schedule-calendar-card:hover{transform:none;border-color:#5a6570;box-shadow:none}\n#scheduleView .schedule-calendar-card.today{border-color:rgba(242,140,24,.75);box-shadow:inset 0 2px 0 rgba(242,140,24,.76)}\n#scheduleView .schedule-calendar-card.live-now{border:1px solid rgba(73,215,154,.75);box-shadow:inset 0 2px 0 rgba(73,215,154,.85)}\n#scheduleView .schedule-calendar-card.off{background:#10161c;border-color:#25303a}\n#scheduleView .schedule-calendar-card-top{display:flex;flex-direction:row;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:0;padding:0}\n#scheduleView .schedule-calendar-day{color:#f2f5f8;font-size:13px;line-height:1.2;font-weight:900;letter-spacing:.045em}\n#scheduleView .schedule-calendar-date{color:#a8b6c3;font-family:var(--font-ui);font-size:11px;font-weight:750;line-height:1.2}\n#scheduleView .schedule-calendar-card-bottom{display:flex;align-items:flex-start;justify-content:flex-end;flex:1;flex-direction:column;gap:10px;margin:0;padding-top:22px;text-align:left;min-height:0}\n#scheduleView .schedule-calendar-time{display:block;width:auto;color:#fff;font-family:var(--font-ui);line-height:1.15}\n#scheduleView .schedule-calendar-time strong{display:flex;align-items:center;justify-content:flex-start;gap:5px;color:#fff;font-size:clamp(13px,1.45vw,17px);font-weight:900;white-space:nowrap}\n#scheduleView .schedule-calendar-time-sep{color:#7e8995;font-size:.92em}\n#scheduleView .schedule-calendar-category{display:inline-flex;max-width:100%;padding:5px 9px;border:1px solid color-mix(in srgb,var(--cat) 40%,#38424b);border-radius:6px;background:color-mix(in srgb,var(--cat) 12%,#151c23);color:#c5d9ef;font-size:10px;font-weight:850;line-height:1.2;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:none}\n#scheduleView .schedule-calendar-card-flags{display:flex;align-items:center;flex-wrap:wrap;gap:6px;max-width:100%}\n#scheduleView .schedule-calendar-badge{display:inline-flex;align-items:center;min-height:19px;padding:3px 7px;border:1px solid rgba(242,140,24,.36);border-radius:6px;background:rgba(242,140,24,.075);color:#ffb15c;font-size:9px;font-weight:900;letter-spacing:.04em}\n#scheduleView .schedule-calendar-badge.live{border-color:rgba(73,215,154,.4);background:rgba(73,215,154,.10);color:#86e2b4}\n#scheduleView .schedule-calendar-note{max-width:100%;color:#a5b2c0;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n#scheduleView .schedule-calendar-off-center{display:flex;align-items:flex-start;justify-content:flex-end;flex:1;flex-direction:column;gap:5px;width:100%;margin:0;padding-top:10px;text-align:left}\n#scheduleView .schedule-calendar-off-center::before{content:none;display:none}\n#scheduleView .schedule-calendar-off-center strong{color:#8997a6;font-size:15px;font-weight:800;letter-spacing:0}\n#scheduleView .schedule-calendar-off-center span{color:#647383;font-size:10px}\n@media(max-width:980px){#scheduleView .schedule-calendar-grid{grid-template-columns:repeat(3,minmax(0,1fr))}#scheduleView .schedule-calendar-time strong{font-size:16px}}\n@media(max-width:700px){#scheduleView .schedule-showcase > .hero{min-height:116px}#scheduleView .schedule-calendar-grid{grid-template-columns:repeat(2,minmax(0,1fr))}#scheduleView .schedule-calendar-summary{gap:10px;padding:15px;min-height:76px}#scheduleView .schedule-summary-tz{display:none}#scheduleView .schedule-live-next{font-size:14px}#scheduleView .schedule-calendar-card,#scheduleView .schedule-calendar-card.off{min-height:154px}#scheduleView .schedule-calendar-week-body{padding:10px}}\n@media(max-width:460px){#scheduleView .schedule-calendar-grid{grid-template-columns:minmax(0,1fr);gap:7px}#scheduleView .schedule-calendar-card,#scheduleView .schedule-calendar-card.off{min-height:96px;padding:11px 12px}#scheduleView .schedule-calendar-card-bottom{padding-top:12px;gap:7px}#scheduleView .schedule-calendar-card.off{min-height:83px}#scheduleView .schedule-calendar-week > summary{padding:12px}#scheduleView .schedule-calendar-week-toggle{font-size:10px}#scheduleView .schedule-calendar-time strong{font-size:16px}}";
}

function yuraScheduleApplyClassicArts(host) {
  host.querySelectorAll("[data-schedule-art]").forEach(card => {
    const art = card.getAttribute("data-schedule-art") || "";
    if (!art) return;
    const safe = art.replaceAll('"', '\\"');
    card.style.backgroundImage = `url("${safe}")`;
    card.classList.add("has-art");
  });
}

function yuraScheduleClassicCardHtml(day, now) {
  const isToday = day.key === now.dateKey;
  const minutes = now.hour * 60 + now.minute;
  const liveNow = isToday && day.enabled && minutes >= day.start && day.end != null && minutes < day.end;
  const weekend = day.dayIndex === 5 || day.dayIndex === 6;
  const classes = ["schedule-calendar-card"];
  if (!day.enabled) classes.push("off");
  if (isToday) classes.push("today");
  if (liveNow) classes.push("live-now");
  if (day.offset < 7) classes.push("near");
  const artAttr = day.enabled ? yuraScheduleEscape(day.artUrl) : "";
  const note = yuraScheduleEscape(day.note);

  if (!day.enabled) {
    return `<article class="${classes.join(" ")}"><div class="schedule-calendar-card-inner"><div class="schedule-calendar-card-top"><span class="schedule-calendar-day">${YURA_SCHEDULE_DAY_NAMES[day.dayIndex]}</span><span class="schedule-calendar-date">${yuraScheduleFormatShortDate(day.dayUtc)}</span></div><div class="schedule-calendar-off-center"><strong>OFF</strong><span>Brak streama</span></div></div></article>`;
  }

  // Work-shift labels (RANO / POPO / NOCKA) are internal operator data and must never
  // leak onto the public schedule. Keep only viewer-facing state badges.
  let status = weekend ? "WEEKEND" : "";
  let badgeClass = weekend ? " weekend" : "";
  if (day.overridden) status = "BONUS";
  if (day.special) status = "SPECIAL";
  if (liveNow) { status = "LIVE"; badgeClass = " live"; }
  const badge = status ? `<span class="schedule-calendar-badge${badgeClass}">${yuraScheduleEscape(status)}</span>` : "";
  const timeRange = `${yuraScheduleEscape(yuraScheduleFormatMinutes(day.start))}&ndash;${yuraScheduleEscape(yuraScheduleFormatMinutes(day.end))}`;
  return `<article class="${classes.join(" ")}" data-schedule-art="${artAttr}"><div class="schedule-calendar-card-inner"><div class="schedule-calendar-card-top"><span class="schedule-calendar-day">${YURA_SCHEDULE_DAY_NAMES[day.dayIndex]}</span><span class="schedule-calendar-date">${yuraScheduleFormatShortDate(day.dayUtc)}</span></div><div class="schedule-calendar-card-bottom">${badge}<strong class="schedule-calendar-category">${yuraScheduleEscape(day.category)}</strong><span class="schedule-calendar-time ${liveNow ? "schedule-live-now" : ""}">${timeRange}</span>${note ? `<span class="schedule-calendar-note">${note}</span>` : ""}</div></div></article>`;
}

function yuraScheduleClassicWeekHtml(weekDays, now, weekIndex) {
  const start = weekDays[0];
  const end = weekDays[weekDays.length - 1];
  const open = weekIndex === 0 ? " open" : "";
  const enabledCount = weekDays.filter(day => day.enabled).length;
  const offCount = weekDays.length - enabledCount;
  const subtitle = weekIndex === 0 ? "Najbli\u017Cszy tydzie\u0144 widoczny od razu" : "Kliknij, aby rozwin\u0105\u0107 tydzie\u0144";
  const weekdayHeaders = weekDays.map(day => `<div class="schedule-calendar-weekday">${YURA_SCHEDULE_DAY_NAMES[day.dayIndex]}</div>`).join("");
  return `<details class="schedule-calendar-week"${open}><summary><div class="schedule-calendar-week-title"><span>TYDZIE\u0143 ${weekIndex + 1} //</span><strong>${yuraScheduleFormatLongDate(start.dayUtc)} \u2014 ${yuraScheduleFormatLongDate(end.dayUtc)}</strong><em>${enabledCount} stream\u00F3w \u2022 ${offCount} OFF \u2022 ${subtitle}</em></div><div class="schedule-calendar-week-toggle">${weekIndex === 0 ? "otwarty domy\u015Blnie" : "rozwi\u0144 / zwi\u0144"}</div></summary><div class="schedule-calendar-week-body"><div class="schedule-calendar-weekdays">${weekdayHeaders}</div><div class="schedule-calendar-grid">${weekDays.map(day => yuraScheduleClassicCardHtml(day, now)).join("")}</div></div></details>`;
}

function renderYuraLiveScheduleClassic() {
  const host = document.getElementById("scheduleView");
  if (!host) return;
  
  const now = yuraScheduleWarsawNowParts();
  const days = yuraScheduleBuildDays(now);
  const next = yuraScheduleNextDay(days, now);
  const nextLabel = next ? `${next.offset === 0 ? "DZI\u015A" : YURA_SCHEDULE_DAY_NAMES[next.dayIndex]} \u2022 ${next.label} \u2022 ${next.category}` : "\u2014";
  const updated = String(yuraScheduleConfig.updatedAt || "").trim();
  let updatedLabel = "AUTO CONFIG";
  if (updated) {
    const stamp = new Date(updated);
    if (!Number.isNaN(stamp.getTime())) updatedLabel = `CONFIG \u2022 ${stamp.toLocaleString("pl-PL", { dateStyle: "short", timeStyle: "short" })}`;
  }
  const weeks = Array.from({ length: 4 }, (_, index) => days.slice(index * 7, index * 7 + 7));

  host.innerHTML = `
    <div class="hero"><div><div class="eyebrow">STREAM CALENDAR // 25 DAYS</div><h1>Grafik</h1><p>Najbli\u017Csze 25 dni w uk\u0142adzie tygodniowym. Pierwszy tydzie\u0144 jest otwarty, kolejne rozwijasz z g\u00F3ry w d\u00F3\u0142.</p></div><div class="status-chip">25 DNI</div></div>
    <div class="schedule-calendar-summary"><div class="schedule-calendar-summary-main"><span class="schedule-calendar-summary-dot"></span><strong>Najbli\u017Cszy stream:<span class="schedule-live-next">${yuraScheduleEscape(nextLabel)}</span></strong></div><div class="schedule-calendar-config">${yuraScheduleEscape(updatedLabel)}</div></div>
    <div class="schedule-calendar-head"><div><span>NAJBLI\u017BSZE 25 DNI //</span><strong>${yuraScheduleFormatLongDate(days[0].dayUtc)} \u2014 ${yuraScheduleFormatLongDate(days[Math.min(4,days.length - 1)].dayUtc)}</strong></div><div class="schedule-calendar-hint">4 TYGODNIE \u2022 1 OTWARTY + 3 ZWIJANE</div></div>
    <div class="schedule-calendar-weeks">${weeks.map((weekDays, index) => yuraScheduleClassicWeekHtml(weekDays, now, index)).join("")}</div>
    <div class="schedule-calendar-range">Pierwszy tydzie\u0144 jest <strong>zawsze otwarty</strong>. Dni OFF nie u\u017Cywaj\u0105 artu.</div>`;
  yuraScheduleApplyClassicArts(host);
}

function yuraScheduleApplyModernArts(host) {
  host.querySelectorAll("[data-schedule-art]").forEach(artHost => {
    const art = artHost.getAttribute("data-schedule-art") || "";
    if (!art) return;
    try {
      const url = new URL(art);
      if (!["https:", "http:"].includes(url.protocol)) return;
      artHost.style.backgroundImage = `linear-gradient(180deg,rgba(9,15,20,.36),rgba(9,15,20,.88)), url(${JSON.stringify(url.href)})`;
      artHost.style.backgroundSize = "cover";
      artHost.style.backgroundPosition = "center";
    } catch { /* Invalid category art: keep neutral background. */ }
  });
}

function yuraScheduleCategoryColor(category) {
  const override=Object.entries(yuraScheduleConfig.categoryColors||{}).find(([k])=>k.toUpperCase()===String(category||'').trim().toUpperCase())?.[1];
  if(typeof override==='string' && /^#[0-9a-f]{6}$/i.test(override))return override;
  const key = String(category || "").trim().toUpperCase();
  if (key.includes("FFXIV") || key.includes("FINAL FANTASY")) return "#4f9cff";
  if (key.includes("TIBIA")) return "#f28c18";
  if (key.includes("MMO")) return "#358fe8";
  if (key.includes("RPG")) return "#f28c18";
  if (key.includes("VARIETY")) return "#ff9b2f";
  if (key.includes("CHAT")) return "#5aa7f5";
  if (key.includes("SPECIAL") || key.includes("EVENT")) return "#f28c18";
  return "#5b8fbe";
}

function yuraScheduleModernCardHtml(day, now) {
  const isToday = day.key === now.dateKey;
  const minutes = now.hour * 60 + now.minute;
  const liveNow = isToday && day.enabled && minutes >= day.start && day.end != null && minutes < day.end;
  const classes = ["schedule-calendar-card"];
  if (!day.enabled) classes.push("off");
  if (isToday) classes.push("today");
  if (liveNow) classes.push("live-now");
  const heading = `<div class="schedule-calendar-card-top"><span class="schedule-calendar-day">${YURA_SCHEDULE_DAY_NAMES[day.dayIndex]}</span><span class="schedule-calendar-date">${yuraScheduleFormatShortDate(day.dayUtc)}</span></div>`;
  if (!day.enabled) return `<article class="${classes.join(" ")}">${heading}<div class="schedule-calendar-off-center"><strong>Wolne</strong><span>Bez transmisji</span></div></article>`;
  const usualDay = yuraScheduleConfig.weeklyRules?.[String(day.dayIndex)]?.enabled !== false;
  const status = liveNow ? "LIVE" : isToday ? "DZISIAJ" : day.special ? "SPECJALNY" : day.overridden && !usualDay ? "BONUS" : "";
  const badge = status ? `<span class="schedule-calendar-badge${liveNow ? " live" : ""}">${status}</span>` : "";
  const note = day.note ? `<span class="schedule-calendar-note" title="${yuraScheduleEscape(day.note)}">${yuraScheduleEscape(day.note)}</span>` : "";
  const flags = badge || note ? `<div class="schedule-calendar-card-flags">${badge}${note}</div>` : "";
  const start = yuraScheduleEscape(yuraScheduleFormatMinutes(day.start));
  const end = yuraScheduleEscape(yuraScheduleFormatMinutes(day.end));
  const time = `<span class="schedule-calendar-time ${liveNow ? "schedule-live-now" : ""}"><strong>${start}<span class="schedule-calendar-time-sep">–</span>${end}</strong></span>`;
  return `<article class="${classes.join(" ")}" data-schedule-art="${yuraScheduleEscape(day.artUrl || "")}" style="--cat:${yuraScheduleCategoryColor(day.category)}">${heading}<div class="schedule-calendar-card-bottom">${time}<strong class="schedule-calendar-category">${yuraScheduleEscape(day.category)}</strong>${flags}</div></article>`;
}

function yuraScheduleModernWeekHtml(weekDays, now, weekIndex) {
  const start = weekDays[0], end = weekDays[weekDays.length - 1];
  const onCount = weekDays.filter(day => day.enabled).length;
  const offCount = weekDays.length - onCount;
  const label = weekIndex === 0 ? "NAJBLIŻSZE DNI" : "KOLEJNE DNI";
  const unit = onCount === 1 ? "transmisja" : onCount >= 2 && onCount <= 4 ? "transmisje" : "transmisji";
  return `<details class="schedule-calendar-week${weekIndex === 0 ? " featured" : ""}"${weekIndex === 0 ? " open" : ""}><summary><div class="schedule-calendar-week-title"><span>${label} · ${String(weekIndex * 5 + 1).padStart(2, "0")}–${String(weekIndex * 5 + weekDays.length).padStart(2, "0")}</span><strong>${yuraScheduleFormatLongDate(start.dayUtc)} — ${yuraScheduleFormatLongDate(end.dayUtc)}</strong><em>${onCount} ${unit}${offCount ? ` · ${offCount} wolne` : ""}</em></div><span class="schedule-calendar-week-toggle">${weekIndex === 0 ? "Zwiń" : "Rozwiń"}</span></summary><div class="schedule-calendar-week-body"><div class="schedule-calendar-grid">${weekDays.map(day => yuraScheduleModernCardHtml(day, now)).join("")}</div></div></details>`;
}

let yuraCalendarMonth=null;
function yuraCalendarMonthHtml(now) {
  const current=new Date(Date.UTC(now.year,now.month-1,1));
  const month=yuraCalendarMonth||current;
  const first=Date.UTC(month.getUTCFullYear(),month.getUTCMonth(),1);
  const last=Date.UTC(month.getUTCFullYear(),month.getUTCMonth()+1,0);
  const start=first-((new Date(first).getUTCDay()+6)%7)*YURA_SCHEDULE_DAY_MS;
  const end=last+(6-(new Date(last).getUTCDay()+6)%7)*YURA_SCHEDULE_DAY_MS;
  const today=Date.UTC(now.year,now.month-1,now.day);
  const horizon=today+365*YURA_SCHEDULE_DAY_MS;
  const cells=[];
  for(let utc=start;utc<=end;utc+=YURA_SCHEDULE_DAY_MS){
    const d=new Date(utc),idx=(d.getUTCDay()+6)%7,key=yuraScheduleDateKey(utc);
    const inMonth=utc>=first&&utc<=last;
    const known=inMonth && (Boolean(yuraScheduleConfig.overrides?.[key])||utc>=today&&utc<=horizon);
    const day=known?yuraScheduleResolveDay(utc,idx,yuraScheduleShiftForMonday(utc-idx*YURA_SCHEDULE_DAY_MS)):null;
    const classes=['yura-month-day',!inMonth?'outside':!known?'unknown':day.enabled?'stream':'off',key===now.dateKey?'today':''].join(' ');
    const event=day?.enabled?'<div class="yura-month-event" style="--event-color:'+yuraScheduleCategoryColor(day.category)+'"><strong>'+yuraScheduleEscape(day.category)+'</strong><span>'+yuraScheduleEscape(yuraScheduleFormatMinutes(day.start))+'–'+(day.end==null?'?':yuraScheduleEscape(yuraScheduleFormatMinutes(day.end)))+'</span></div>':day&&!day.enabled?'<small>Wolne</small>':'';
    cells.push('<div class="'+classes+'"><span class="yura-month-date">'+d.getUTCDate()+'</span>'+event+'</div>');
  }
  const label=new Intl.DateTimeFormat('pl-PL',{month:'long',year:'numeric',timeZone:'UTC'}).format(month);
  return '<div class="yura-month-nav"><button type="button" data-month-step="-1" aria-label="Poprzedni miesiąc">‹</button><strong>'+label+'</strong><button type="button" data-month-step="1" aria-label="Następny miesiąc">›</button></div><div class="yura-month-grid">'+['PN','WT','ŚR','CZW','PT','SOB','ND'].map(x=>'<div class="yura-month-weekday">'+x+'</div>').join('')+cells.join('')+'</div><p class="yura-month-legend">Planowane transmisje · dni wolne · puste dni bez dostępnego grafiku</p>';
}
function renderYuraLiveScheduleModern() {
  const host = document.getElementById("scheduleView");
  if (!host) return;
  const now = yuraScheduleWarsawNowParts();
  const days = yuraScheduleBuildDays(now);
  const next = yuraScheduleNextDay(days, now);
  const nextLabel = next ? `${next.offset === 0 ? "DZIŚ" : YURA_SCHEDULE_DAY_NAMES[next.dayIndex]} · ${next.label} · ${next.category}` : "Brak zaplanowanych transmisji";
  const monthOpen=host.querySelector("#yuraMonthDetails")?.open===true;
  const expanded = new Set(Array.from(host.querySelectorAll(".schedule-calendar-week[open]")).map(el => el.dataset.block).filter(Boolean));
  const hadBlocks = host.querySelector(".schedule-calendar-week") !== null;
  host.innerHTML = `
    <section class="schedule-showcase">
      <div class="hero"><div><div class="eyebrow">Y.U.R.A. NETWORK / GRAFIK</div><h1>Grafik</h1><p>Sprawdź, kiedy widzimy się na streamie.</p></div></div>
      <div class="schedule-calendar-summary"><div class="schedule-calendar-summary-main"><span class="schedule-calendar-summary-dot" aria-hidden="true"></span><div class="schedule-next-copy"><span class="schedule-next-label">NAJBLIŻSZY STREAM</span><strong class="schedule-live-next">${yuraScheduleEscape(nextLabel)}</strong></div></div><span class="schedule-summary-tz">CZAS POLSKI</span></div>
      <div class="schedule-calendar-head"><div><span>PLAN TRANSMISJI</span><strong>${yuraScheduleFormatLongDate(days[0].dayUtc)} — ${yuraScheduleFormatLongDate(days[Math.min(4,days.length - 1)].dayUtc)}</strong></div><span class="schedule-calendar-hint">5 DNI + KALENDARZ</span></div>
      <div class="schedule-calendar-weeks">${yuraScheduleModernWeekHtml(days.slice(0,5),now,0)}</div>
      <details id="yuraMonthDetails" class="schedule-calendar-week yura-month-details"${monthOpen?' open':''}><summary><div class="schedule-calendar-week-title"><span>KALENDARZ MIESIĘCZNY</span><strong>Pełny grafik</strong></div><span class="schedule-calendar-week-toggle">Rozwiń</span></summary><div id="yuraMonthBody" class="yura-month-body">${yuraCalendarMonthHtml(now)}</div></details>
    </section>`;
  yuraScheduleApplyModernArts(host);
  const monthPanel=host.querySelector('#yuraMonthDetails');
  const monthBody=host.querySelector('#yuraMonthBody');
  monthBody.addEventListener('click',e=>{
    const button=e.target.closest('[data-month-step]');if(!button)return;
    const m=yuraCalendarMonth||new Date(Date.UTC(now.year,now.month-1,1));
    yuraCalendarMonth=new Date(Date.UTC(m.getUTCFullYear(),m.getUTCMonth()+Number(button.dataset.monthStep),1));
    monthBody.innerHTML=yuraCalendarMonthHtml(now);
  });
  const label=monthPanel.querySelector('.schedule-calendar-week-toggle');
  const update=()=>label.textContent=monthPanel.open?'Zwiń':'Rozwiń';
  monthPanel.addEventListener('toggle',update);update();
  host.querySelectorAll(".schedule-calendar-weeks > .schedule-calendar-week").forEach((block, index) => {
    block.dataset.block = String(index);
    if (hadBlocks && index===0) block.open = expanded.has(String(index));
    const label = block.querySelector(".schedule-calendar-week-toggle");
    const refreshLabel = () => { if (label) label.textContent = block.open ? "Zwiń" : "Rozwiń"; };
    block.addEventListener("toggle", refreshLabel);
    refreshLabel();
  });
}
function renderYuraLiveSchedule() {
  const rawLayout = String(yuraScheduleConfig.publicLayout || "MODERN").trim().toUpperCase();
  const layout = ["CLASSIC","MODERN","SLIM"].includes(rawLayout) ? rawLayout : "MODERN";
  yuraScheduleEnsureStyles(layout);
  if (layout === "CLASSIC") renderYuraLiveScheduleClassic();
  else renderYuraLiveScheduleModern();
}

function yuraScheduleStartAutoRefresh() {
  if (yuraScheduleTimer) window.clearInterval(yuraScheduleTimer);
  yuraScheduleLoadConfig();
  yuraScheduleTimer = window.setInterval(() => {
    if (!document.hidden) yuraScheduleLoadConfig();
  }, 60 * 1000);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) yuraScheduleLoadConfig();
});

yuraScheduleStartAutoRefresh();
// YURA_LEVELS_NATIVE_VIEW_V88
const YURA_LEVELS_CLOUD = "https://yura-cloud.heiyeshi.workers.dev";
const YURA_LEVELS_CACHE_KEY = "yura-levels-native-last-good-v1";
const YURA_LEVELS_STYLE_CACHE_KEY = "yura-levels-bar-style-v1";
let yuraLevelsBarStyle = "MODERN";
let yuraLevelsHost = null;
let yuraLevelsPanel = null;
let yuraLevelsHiddenChildren = [];
let yuraLevelsEntries = [];
let yuraLevelsTimer = null;

function yuraLevelsEsc(value) {
  return String(value ?? "")
    .replaceAll("&","&amp;")
    .replaceAll("<","&lt;")
    .replaceAll(">","&gt;")
    .replaceAll('"',"&quot;")
    .replaceAll("'","&#39;");
}

function yuraLevelsTotalExp(level) {
  const l = Math.max(1, Math.trunc(Number(level) || 1));
  if (l <= 1) return 0;
  return Math.max(0, Math.trunc((50 * (l*l*l - 6*l*l + 17*l - 12)) / 3));
}

function yuraLevelsLevelForExp(exp) {
  const value = Math.max(0, Math.trunc(Number(exp) || 0));
  let lo = 1, hi = 2;
  while (hi < 1000000 && yuraLevelsTotalExp(hi) <= value) {
    lo = hi;
    hi = Math.min(1000000, hi * 2);
    if (hi === lo) break;
  }
  while (lo + 1 < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (yuraLevelsTotalExp(mid) <= value) lo = mid;
    else hi = mid;
  }
  return lo;
}

function yuraLevelsProgress(exp) {
  const lvl = yuraLevelsLevelForExp(exp);
  const start = yuraLevelsTotalExp(lvl);
  const next = yuraLevelsTotalExp(lvl + 1);
  return {
    lvl,
    progress: Math.max(0, exp - start),
    target: Math.max(1, next - start)
  };
}

function yuraLevelsStamp(raw) {
  const d = new Date(raw || "");
  if (Number.isNaN(d.getTime())) return "\u2014";
  return d.toLocaleString("pl-PL", {
    day:"2-digit", month:"2-digit", hour:"2-digit", minute:"2-digit"
  });
}

function yuraLevelsFindVisibleHeading() {
  return [...document.querySelectorAll("h1,h2")].find(el => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const text = String(el.textContent || "").replace(/\s+/g," ").trim();
    return /^(Komendy kana\u0142u|Ranking|O mnie|Harmonogram)$/i.test(text);
  }) || null;
}

function yuraLevelsFindMainHost() {
  const heading = yuraLevelsFindVisibleHeading();
  if (!heading) return null;

  const hr = heading.getBoundingClientRect();
  let node = heading.parentElement;
  let best = null;

  // Walk only inside the same RIGHT content column. The previous implementation
  // used generic width/left thresholds and could miss the actual page host.
  while (node && node !== document.body && node !== document.documentElement) {
    const r = node.getBoundingClientRect();
    const sameRightColumn = r.left >= Math.max(250, hr.left - 130);
    const usefulWidth = r.width >= 620;
    const usefulHeight = r.height >= 260;

    if (sameRightColumn && usefulWidth && usefulHeight)
      best = node;

    // Once an ancestor jumps far left toward the profile/sidebar, stop.
    if (r.left < hr.left - 170)
      break;

    node = node.parentElement;
  }

  return best;
}

function yuraLevelsEnsureStyle() {
  if (document.getElementById("yura-levels-native-style")) return;

  const style = document.createElement("style");
  style.id = "yura-levels-native-style";
  style.textContent = `
    .yura-levels-native{width:100%;min-width:0;color:#f5f7fa}
    .yura-levels-native *{box-sizing:border-box}
    .yura-levels-hero{display:flex;align-items:flex-end;justify-content:space-between;gap:24px;margin:0 0 22px}
    .yura-levels-eyebrow{font:900 10px Consolas,monospace;letter-spacing:.16em;color:#f28c18;margin-bottom:8px}
    .yura-levels-title{font-size:52px;line-height:.95;letter-spacing:-.045em;margin:0 0 8px}
    .yura-levels-subtitle{margin:0;color:#8d9aaa;font-size:15px;line-height:1.35}
    .yura-levels-live{flex:0 0 auto;border:1px solid rgba(72,214,148,.45);background:rgba(72,214,148,.08);color:#76e9b4;border-radius:999px;padding:8px 13px;font:10px Consolas,monospace;letter-spacing:.08em}
    .yura-levels-tabs{display:flex;gap:8px;border-bottom:1px solid #223141;margin-bottom:18px}
    .yura-levels-tab{border:0;border-bottom:2px solid transparent;background:transparent;color:#8190a0;padding:12px 17px 11px;cursor:pointer;font:900 11px Consolas,monospace;letter-spacing:.08em}
    .yura-levels-tab.active{color:#fff;border-bottom-color:#f28c18}
    .yura-levels-toolbar{display:grid;grid-template-columns:1fr auto;gap:12px;border:1px solid #223141;border-radius:15px;padding:17px;margin-bottom:12px;background:rgba(12,19,27,.88)}
    .yura-levels-meta{display:flex;gap:38px;align-items:center}
    .yura-levels-metric small{display:block;color:#6f8092;font:9px Consolas,monospace;letter-spacing:.13em}
    .yura-levels-metric strong{display:block;margin-top:5px;font:12px Consolas,monospace;color:#f5f6f8}
    .yura-levels-status{color:#72e3ad!important}
    .yura-levels-search{width:290px;border:1px solid #31455b;background:#080e14;color:white;border-radius:10px;padding:10px 12px;outline:none}
    .yura-levels-search:focus{border-color:#6d4917}
    .yura-levels-podium{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:13px;margin-bottom:14px;min-height:185px}
    .yura-levels-card{min-height:185px;border:1px solid #223141;border-radius:15px;padding:20px;background:linear-gradient(135deg,rgba(242,140,24,.06),#0b1118 55%);position:relative;overflow:hidden}
    .yura-levels-card:first-child{border-color:#9a5e0d;background:linear-gradient(135deg,rgba(242,140,24,.13),#0c1219 60%)}
    .yura-levels-card:after{position:absolute;right:20px;top:12px;font:72px Georgia,serif;color:rgba(242,140,24,.13)}
    .yura-levels-card:nth-child(1):after{content:"I"}.yura-levels-card:nth-child(2):after{content:"II"}.yura-levels-card:nth-child(3):after{content:"III"}
    .yura-levels-ranktag{font:900 9px Consolas,monospace;color:#f28c18;letter-spacing:.12em}
    .yura-levels-name{font-size:27px;font-weight:850;margin-top:43px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .yura-levels-level{font:900 22px Consolas,monospace;margin-top:8px}
    .yura-levels-exp{font:9px Consolas,monospace;color:#6f8294;letter-spacing:.1em;margin-top:5px}
    .yura-levels-table{border:1px solid #223141;border-radius:15px;overflow:hidden;background:#091017;min-height:340px}
    .yura-levels-head,.yura-levels-row{display:grid;grid-template-columns:90px minmax(180px,1.4fr) 150px 180px;align-items:center;gap:12px;padding:0 18px}
    .yura-levels-head{height:38px;border-bottom:1px solid #223141;font:9px Consolas,monospace;color:#65788a;letter-spacing:.12em}
    .yura-levels-row{min-height:61px;border-bottom:1px solid rgba(255,255,255,.045);font-size:14px}
    .yura-levels-row:last-child{border-bottom:0}
    .yura-levels-pos{font:900 11px Consolas,monospace;color:#f28c18}
    .yura-levels-user{font-weight:800}
    .yura-levels-pill{justify-self:start;border:1px solid #37485a;border-radius:999px;padding:5px 9px;font:900 10px Consolas,monospace;color:#a9d1ff}
    .yura-levels-expval{justify-self:end;font:900 12px Consolas,monospace}
    .yura-levels-progress{height:4px;border-radius:99px;background:#182330;margin-top:7px;overflow:hidden}
    .yura-levels-progress i{display:block;height:100%;background:linear-gradient(90deg,#f28c18,#3b9cff);border-radius:99px}
    .yura-levels-tibia-stat{display:none;margin-top:8px;width:min(100%,430px);font-family:Consolas,monospace;color:#e7e7e7;text-shadow:1px 1px 0 #000}
    .yura-levels-native.yura-levels-style-tibia .yura-levels-progress-modern{display:none}
    .yura-levels-native.yura-levels-style-tibia .yura-levels-tibia-stat{display:block}
    .yura-levels-tibia-line{display:flex;align-items:center;justify-content:space-between;font-size:12px;font-weight:900;letter-spacing:.03em;line-height:1.1}
    .yura-levels-tibia-bar{height:8px;margin:4px 0 5px;border:1px solid #6a6a6a;background:#101010;box-shadow:inset 0 0 0 1px #000;overflow:hidden}
    .yura-levels-tibia-bar i{display:block;height:100%;background:#d40000;box-shadow:inset 0 1px 0 rgba(255,255,255,.15)}
    .yura-levels-empty{padding:36px;text-align:center;color:#788898}
    .yura-levels-expgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:14px}
    .yura-levels-calc{border:1px solid #223141;border-radius:14px;background:#0b1219;padding:16px}
    .yura-levels-calc h3{margin:0 0 12px;font-size:14px}
    .yura-levels-calcline{display:grid;grid-template-columns:1fr auto;gap:8px}
    .yura-levels-calc input{background:#070d13;color:#fff;border:1px solid #31455b;border-radius:9px;padding:10px}
    .yura-levels-calc button{background:#142335;color:#fff;border:1px solid #36526f;border-radius:9px;padding:9px 12px;cursor:pointer}
    .yura-levels-calcresult{font:11px Consolas,monospace;color:#9fb2c6;margin-top:10px;min-height:16px}
    .yura-levels-note{color:#778797;font-size:12px;margin:0 0 12px}
    .yura-levels-hidden{display:none!important}
    @media(max-width:1050px){.yura-levels-podium{grid-template-columns:1fr}.yura-levels-toolbar{grid-template-columns:1fr}.yura-levels-search{width:100%}}
  `;
  document.head.appendChild(style);
}

function yuraLevelsSetNavActive(active) {
  const levels = document.querySelector("[data-yura-levels-nav='1']");
  if (!levels) return;
  const navItems = [...document.querySelectorAll("a,button,[data-view]")];
  if (active) {
    navItems.forEach(el => {
      if (el === levels) return;
      el.classList.remove("active","is-active","selected");
      el.removeAttribute("aria-current");
    });
    levels.classList.add("active");
    levels.setAttribute("aria-current","page");
  } else {
    levels.classList.remove("active","is-active","selected");
    levels.removeAttribute("aria-current");
  }
}

function yuraLevelsNormalizeBarStyle(value) {
  return "MODERN";
}

function yuraLevelsApplyBarStyle(value) {
  yuraLevelsBarStyle = yuraLevelsNormalizeBarStyle(value);
  try { localStorage.setItem(YURA_LEVELS_STYLE_CACHE_KEY, yuraLevelsBarStyle); } catch {}
  if (yuraLevelsPanel) {
    const root = yuraLevelsPanel.querySelector(".yura-levels-native");
    root?.classList.toggle("yura-levels-style-tibia", yuraLevelsBarStyle === "TIBIA");
    const label = yuraLevelsPanel.querySelector("[data-yura-levels-style-label]");
    if (label) label.textContent = yuraLevelsBarStyle;
    yuraLevelsRenderRanking();
  }
}

async function yuraLevelsLoadDisplayConfig() {
  try {
    const r = await fetch(`network-config.json?_=${Date.now()}`, { cache:"no-store" });
    if (!r.ok) throw new Error(`network config ${r.status}`);
    const cfg = await r.json();
    yuraLevelsApplyBarStyle(cfg?.levelsBarStyle || "MODERN");
  } catch {
    // Keep cached/default style if schedule config is temporarily unavailable.
  }
}

function yuraLevelsMarkup() {
  return `
    <section class="yura-levels-native">
      <div class="yura-levels-hero">
        <div>
          <div class="yura-levels-eyebrow">Y.U.R.A. LEVEL NETWORK</div>
          <h1 class="yura-levels-title">Levels</h1>
          <p class="yura-levels-subtitle">Publiczny ranking poziom\u00f3w Y.U.R.A. oraz tabela do\u015bwiadczenia oparta 1:1 o klasyczn\u0105 krzyw\u0105 Tibii.</p>
        </div>
        <div class="yura-levels-live">LIVE DATA</div>
      </div>

      <div class="yura-levels-tabs">
        <button class="yura-levels-tab active" data-yura-levels-tab="ranking">RANKING</button>
        <button class="yura-levels-tab" data-yura-levels-tab="table">EXP TABLE</button>
      </div>

      <div data-yura-levels-view="ranking">
        <div class="yura-levels-toolbar">
          <div class="yura-levels-meta">
            <div class="yura-levels-metric"><small>EXP SYNC</small><strong>5 MIN</strong></div>
            <div class="yura-levels-metric"><small>LAST SYNC</small><strong data-yura-levels-last>\u2014</strong></div>
            <div class="yura-levels-metric"><small>STATUS</small><strong class="yura-levels-status" data-yura-levels-status>\u0141ADOWANIE</strong></div>
            <div class="yura-levels-metric"><small>BAR STYLE</small><strong data-yura-levels-style-label>MODERN</strong></div>
          </div>
          <input class="yura-levels-search" data-yura-levels-search placeholder="\u2315 Szukaj siebie na li\u015bcie\u2026">
        </div>
        <div class="yura-levels-podium" data-yura-levels-podium></div>
        <div class="yura-levels-table">
          <div class="yura-levels-head"><div>POZYCJA</div><div>U\u017bYTKOWNIK</div><div>LEVEL</div><div style="text-align:right">TOTAL EXP</div></div>
          <div data-yura-levels-rows></div>
        </div>
      </div>

      <div class="yura-levels-hidden" data-yura-levels-view="table">
        <div class="yura-levels-expgrid">
          <div class="yura-levels-calc">
            <h3>EXP \u2192 LEVEL</h3>
            <div class="yura-levels-calcline"><input data-yura-exp-input type="number" min="0" value="9300"><button data-yura-exp-calc>OBLICZ</button></div>
            <div class="yura-levels-calcresult" data-yura-exp-result></div>
          </div>
          <div class="yura-levels-calc">
            <h3>LEVEL \u2192 TOTAL EXP</h3>
            <div class="yura-levels-calcline"><input data-yura-level-input type="number" min="1" max="100" value="50"><button data-yura-level-calc>OBLICZ</button></div>
            <div class="yura-levels-calcresult" data-yura-level-result></div>
          </div>
        </div>
        <p class="yura-levels-note">Tabela LVL 1\u2013100 jest generowana z tej samej formu\u0142y co YURA Desktop i YURA Cloud.</p>
        <div class="yura-levels-table">
          <div class="yura-levels-head"><div>LEVEL</div><div>TOTAL EXP</div><div>OD POPRZEDNIEGO</div><div style="text-align:right">DO NAST\u0118PNEGO</div></div>
          <div data-yura-exp-rows></div>
        </div>
      </div>
    </section>`;
}

function yuraLevelsNormalizeEntry(x) {
  const exp = Math.max(0, Number(x?.exp || 0) || 0);
  const p = yuraLevelsProgress(exp);
  return {
    login:String(x?.login || ""),
    name:String(x?.name || x?.login || "\u2014"),
    exp,
    level:Number(x?.level || p.lvl) || p.lvl,
    progress:Number(x?.progress ?? p.progress),
    target:Number(x?.target ?? p.target)
  };
}

function yuraLevelsRenderRanking() {
  if (!yuraLevelsPanel) return;
  const nf = new Intl.NumberFormat("pl-PL");
  const input = yuraLevelsPanel.querySelector("[data-yura-levels-search]");
  const q = String(input?.value || "").trim().toLowerCase();
  const filtered = yuraLevelsEntries.filter(x => !q || x.name.toLowerCase().includes(q) || x.login.toLowerCase().includes(q));

  const podium = yuraLevelsPanel.querySelector("[data-yura-levels-podium]");
  podium.innerHTML = yuraLevelsEntries.slice(0,3).map((x,i) => `
    <article class="yura-levels-card">
      <div class="yura-levels-ranktag">RANK ${String(i+1).padStart(2,"0")}</div>
      <div class="yura-levels-name">${yuraLevelsEsc(x.name)}</div>
      <div class="yura-levels-level">LVL ${nf.format(x.level)}</div>
      <div class="yura-levels-exp">${nf.format(x.exp)} YURA EXP</div>
    </article>`).join("");

  const rows = yuraLevelsPanel.querySelector("[data-yura-levels-rows]");
  if (!filtered.length) {
    rows.innerHTML = `<div class="yura-levels-empty">Brak wynik\u00f3w.</div>`;
    return;
  }

  rows.innerHTML = filtered.map(x => {
    const realPos = yuraLevelsEntries.indexOf(x) + 1;
    const pct = Math.max(0, Math.min(100, (x.progress / Math.max(1,x.target)) * 100));
    return `
      <div class="yura-levels-row">
        <div class="yura-levels-pos">${String(realPos).padStart(2,"0")}</div>
        <div><div class="yura-levels-user">${yuraLevelsEsc(x.name)}</div>
          <div class="yura-levels-progress yura-levels-progress-modern"><i style="width:${pct.toFixed(2)}%"></i></div>
          <div class="yura-levels-tibia-stat">
            <div class="yura-levels-tibia-line"><span>Level</span><strong>${nf.format(x.level)}</strong></div>
            <div class="yura-levels-tibia-bar"><i style="width:${pct.toFixed(2)}%"></i></div>
            <div class="yura-levels-tibia-line"><span>Experience</span><strong>${nf.format(x.exp)}</strong></div>
          </div>
        </div>
        <div><span class="yura-levels-pill">LVL ${nf.format(x.level)}</span></div>
        <div class="yura-levels-expval">${nf.format(x.exp)}</div>
      </div>`;
  }).join("");
}

function yuraLevelsRenderExpTable() {
  if (!yuraLevelsPanel) return;
  const nf = new Intl.NumberFormat("pl-PL");
  let html = "";
  for (let lvl=1; lvl<=100; lvl++) {
    const total = yuraLevelsTotalExp(lvl);
    const prev = lvl <= 1 ? 0 : total - yuraLevelsTotalExp(lvl-1);
    const next = yuraLevelsTotalExp(lvl+1) - total;
    html += `
      <div class="yura-levels-row">
        <div class="yura-levels-pos">${lvl}</div>
        <div class="yura-levels-user">${nf.format(total)} EXP</div>
        <div><span class="yura-levels-pill">${lvl===1 ? "\u2014" : nf.format(prev)}</span></div>
        <div class="yura-levels-expval">${nf.format(next)}</div>
      </div>`;
  }
  yuraLevelsPanel.querySelector("[data-yura-exp-rows]").innerHTML = html;
}

function yuraLevelsPrimeImmediate() {
  if (!yuraLevelsPanel) return false;

  const status = yuraLevelsPanel.querySelector("[data-yura-levels-status]");
  const last = yuraLevelsPanel.querySelector("[data-yura-levels-last]");

  if (Array.isArray(yuraLevelsEntries) && yuraLevelsEntries.length > 0) {
    status.textContent = "LIVE DATA";
    yuraLevelsRenderRanking();
    return true;
  }

  try {
    const cached = JSON.parse(localStorage.getItem(YURA_LEVELS_CACHE_KEY) || "null");
    if (cached && Array.isArray(cached.entries)) {
      yuraLevelsEntries = cached.entries
        .map(yuraLevelsNormalizeEntry)
        .sort((a,b)=>b.exp-a.exp || a.name.localeCompare(b.name));
      last.textContent = yuraLevelsStamp(cached?.generated_at_utc || cached?.updatedAt);
      status.textContent = "REFRESHING";
      yuraLevelsRenderRanking();
      return true;
    }
  } catch {}

  return false;
}

async function yuraLevelsLoad(force=false) {
  if (!yuraLevelsPanel) return;
  if (document.hidden && !force) return;

  const status = yuraLevelsPanel.querySelector("[data-yura-levels-status]");
  const last = yuraLevelsPanel.querySelector("[data-yura-levels-last]");

  try {
    const r = await fetch(`${YURA_LEVELS_CLOUD}/api/levels?_=${Date.now()}`, { cache:"no-store" });
    if (!r.ok) throw new Error(`levels ${r.status}`);
    const data = await r.json();

    yuraLevelsEntries = (Array.isArray(data?.entries) ? data.entries : [])
      .map(yuraLevelsNormalizeEntry)
      .sort((a,b) => b.exp-a.exp || a.name.localeCompare(b.name));

    localStorage.setItem(YURA_LEVELS_CACHE_KEY, JSON.stringify(data));
    last.textContent = yuraLevelsStamp(data?.generated_at_utc || data?.updatedAt || new Date().toISOString());
    status.textContent = "LIVE DATA";
    yuraLevelsRenderRanking();
  } catch (err) {
    try {
      const cached = JSON.parse(localStorage.getItem(YURA_LEVELS_CACHE_KEY) || "null");
      if (cached && Array.isArray(cached.entries)) {
        yuraLevelsEntries = cached.entries.map(yuraLevelsNormalizeEntry).sort((a,b)=>b.exp-a.exp || a.name.localeCompare(b.name));
        last.textContent = yuraLevelsStamp(cached?.generated_at_utc || cached?.updatedAt);
        status.textContent = "LAST GOOD DATA";
        yuraLevelsRenderRanking();
        return;
      }
    } catch {}
    status.textContent = "SYNC ERROR";
    console.error(err);
  }
}

function yuraLevelsWire() {
  if (!yuraLevelsPanel) return;

  yuraLevelsPanel.querySelectorAll("[data-yura-levels-tab]").forEach(btn => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-yura-levels-tab");
      yuraLevelsPanel.querySelectorAll("[data-yura-levels-tab]").forEach(x => x.classList.toggle("active", x===btn));
      yuraLevelsPanel.querySelectorAll("[data-yura-levels-view]").forEach(view => {
        view.classList.toggle("yura-levels-hidden", view.getAttribute("data-yura-levels-view") !== target);
      });
    });
  });

  yuraLevelsPanel.querySelector("[data-yura-levels-search]")?.addEventListener("input", yuraLevelsRenderRanking);

  yuraLevelsPanel.querySelector("[data-yura-exp-calc]")?.addEventListener("click", () => {
    const nf = new Intl.NumberFormat("pl-PL");
    const input = yuraLevelsPanel.querySelector("[data-yura-exp-input]");
    const exp = Math.max(0, Math.trunc(Number(input?.value) || 0));
    const p = yuraLevelsProgress(exp);
    yuraLevelsPanel.querySelector("[data-yura-exp-result]").textContent =
      `LVL ${p.lvl} \u2022 ${nf.format(p.progress)} / ${nf.format(p.target)} EXP`;
  });

  yuraLevelsPanel.querySelector("[data-yura-level-calc]")?.addEventListener("click", () => {
    const nf = new Intl.NumberFormat("pl-PL");
    const input = yuraLevelsPanel.querySelector("[data-yura-level-input]");
    const lvl = Math.max(1, Math.min(100, Math.trunc(Number(input?.value) || 1)));
    input.value = String(lvl);
    yuraLevelsPanel.querySelector("[data-yura-level-result]").textContent =
      `LVL ${lvl} wymaga ${nf.format(yuraLevelsTotalExp(lvl))} \u0142\u0105cznego EXP`;
  });

  yuraLevelsRenderExpTable();
}

function yuraShowLevelsView(pushHistory=true) {
  const host = yuraLevelsFindMainHost();

  // Never navigate to standalone Levels from the sidebar anymore.
  // If host discovery fails, leave the current page intact and retry shortly.
  if (!host) {
    window.setTimeout(() => yuraShowLevelsView(pushHistory), 120);
    return;
  }

  yuraLevelsEnsureStyle();
  yuraLevelsHost = host;

  if (!yuraLevelsPanel) {
    yuraLevelsHiddenChildren = [...host.children].map(el => ({el, display:el.style.display}));
    yuraLevelsHiddenChildren.forEach(x => x.el.style.display = "none");

    const panel = document.createElement("div");
    panel.id = "yura-levels-native-view";
    panel.innerHTML = yuraLevelsMarkup();
    host.appendChild(panel);
    yuraLevelsPanel = panel;

    yuraLevelsWire();
    try { yuraLevelsApplyBarStyle(localStorage.getItem(YURA_LEVELS_STYLE_CACHE_KEY) || "MODERN"); } catch { yuraLevelsApplyBarStyle("MODERN"); }
    yuraLevelsPrimeImmediate();
    yuraLevelsLoad(true);
    yuraLevelsLoadDisplayConfig();
    yuraLevelsTimer = window.setInterval(() => {
      yuraLevelsLoad(false);
      yuraLevelsLoadDisplayConfig();
    }, 5*60*1000);
  }

  yuraLevelsSetNavActive(true);

  if (pushHistory) {
    const url = new URL(window.location.href);
    url.searchParams.set("yuraView","levels");
    history.pushState({yuraView:"levels"},"",url);
  }
}

function yuraHideLevelsView(updateHistory=true) {
  if (yuraLevelsTimer) {
    window.clearInterval(yuraLevelsTimer);
    yuraLevelsTimer = null;
  }

  if (yuraLevelsPanel) {
    yuraLevelsPanel.remove();
    yuraLevelsPanel = null;
  }

  yuraLevelsHiddenChildren.forEach(x => {
    if (x?.el) x.el.style.display = x.display || "";
  });

  yuraLevelsHiddenChildren = [];
  yuraLevelsHost = null;
  yuraLevelsSetNavActive(false);

  if (updateHistory) {
    const url = new URL(window.location.href);
    url.searchParams.delete("yuraView");
    history.replaceState({}, "", url);
  }
}


const YURA_STREAM_MAP_CACHE_KEY = "yura-stream-map-last-good-v1";
let yuraStreamMapHost = null;
let yuraStreamMapPanel = null;
let yuraStreamMapHiddenChildren = [];

function yuraStreamMapDefaults() {
  return {
    title:"Mapa",
    subtitle:"Jak dzialaja punkty, EXP, level i nagrody na kanale.",
    intro:"Na streamie dzialaja trzy rozne systemy. Kazdy ma inne zastosowanie i nie zastepuja sie wzajemnie.",
    twitchTitle:"Punkty Twitch (TTV)",
    twitchSummary:"Natywne punkty kanalu Twitch.",
    twitchEarn:"Glownie za ogladanie streama i aktywnosc na kanale.",
    twitchUse:"Redeemy kanalowe, interakcje i efekty na streamie.",
    twitchRewards:"Nagrody przypisane do redeemow Twitch.",
    yuraTitle:"YURA Points",
    yuraSummary:"Wlasna ekonomia streama Y.U.R.A.",
    yuraEarn:"Za obecnosc na streamie, aktywnosc i inne akcje Y.U.R.A.",
    yuraUse:"Raffle, gamble, ranking i inne systemy ekonomii Y.U.R.A.",
    yuraRewards:"M.in. GAINS VIP i nagrody powiazane z ekonomia Y.U.R.A.",
    levelTitle:"YURA EXP / Level",
    levelSummary:"Staly progres widza - EXP nie jest waluta.",
    levelEarn:"Za czat, pierwsza wiadomosc na streamie, suby i inne zrodla EXP.",
    levelUse:"Buduje poziom widza, ranking leveli i przyszle odblokowania.",
    levelRewards:"Nagrody i odblokowania zalezne od levela beda rozwijane wraz z systemem.",
    footer:"GAINS to EXP zdobyty w danym miesiącu. LEVELS pokazuje poziom, a POINTS saldo Y.U.R.A. Points. Punkty Twitch, punkty Y.U.R.A. i EXP nie są tą samą walutą."
  };
}

// Stream Map now shares the About page's lightweight styling from styles.css.
// Keep this hook for compatibility with older callers.
function yuraStreamMapEnsureStyle() {}

function yuraStreamMapMerge(raw) {
  const d = yuraStreamMapDefaults();
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {...d};
  for (const key of Object.keys(d)) {
    const v = String(src[key] ?? "").trim();
    if (v) out[key] = v;
  }
  return out;
}

function yuraStreamMapMarkup(data) {
  const m = yuraStreamMapMerge(data);

  // Titles and descriptions stay editable through network-config.json / YURA Desktop.
  // Only the key differences are shown publicly; redundant rewards and flow charts
  // were removed to match the clean About view.
  const item = (number, title, summary, earn, use) => `
    <div class="yura-stream-map-item">
      <span class="yura-stream-map-number" aria-hidden="true">${number}</span>
      <div class="yura-stream-map-item-copy">
        <h2>${yuraLevelsEsc(title)}</h2>
        <p>${yuraLevelsEsc(summary)}</p>
        <p><strong>Zdobywanie:</strong> ${yuraLevelsEsc(earn)}</p>
        <p><strong>Wykorzystanie:</strong> ${yuraLevelsEsc(use)}</p>
      </div>
    </div>`;

  return `
    <div class="yura-stream-map">
      <div class="hero">
        <div>
          <div class="eyebrow">PRZEWODNIK KANAŁU</div>
          <h1>Mapa</h1>
          <p>Najważniejsze informacje o punktach i poziomach na kanale.</p>
        </div>
      </div>

      <article class="about-main-card yura-stream-map-guide">
        <div class="yura-stream-map-heading">
          <strong>Jak to działa?</strong>
          <p>${yuraLevelsEsc(yuraScheduleConfig.pageTexts?.['map.intro']||'Trzy osobne systemy — każdy służy do czegoś innego.')}</p>
        </div>

        <div class="yura-stream-map-items">
          ${item("01",m.twitchTitle,m.twitchSummary,m.twitchEarn,m.twitchUse)}
          ${item("02",m.yuraTitle,m.yuraSummary,m.yuraEarn,m.yuraUse)}
          ${item("03",m.levelTitle,m.levelSummary,m.levelEarn,m.levelUse)}
        </div>

        <p class="yura-stream-map-note">
          ${yuraLevelsEsc(yuraScheduleConfig.pageTexts?.['map.footer']||yuraStreamMapDefaults().footer)}
        </p>
      </article>

      <nav class="about-links yura-stream-map-links" aria-label="Sprawdź więcej">
        <a class="about-link-card" href="?yuraView=commands">
          <span>KOMENDY //</span>
          <strong>Sprawdź komendy kanału</strong>
        </a>
        <a class="about-link-card" href="?yuraView=leaderboard">
          <span>Y.U.R.A. //</span>
          <strong>Zobacz ranking</strong>
        </a>
      </nav>
    </div>`;
}

async function yuraStreamMapLoad() {
  let data = null;
  try {
    const r = await fetch(`network-config.json?_=${Date.now()}`, {cache:"no-store"});
    if (!r.ok) throw new Error(`network config ${r.status}`);
    const cfg = await r.json();
    data = yuraStreamMapMerge(cfg?.streamMap);
    localStorage.setItem(YURA_STREAM_MAP_CACHE_KEY, JSON.stringify(data));
  } catch {
    try { data = yuraStreamMapMerge(JSON.parse(localStorage.getItem(YURA_STREAM_MAP_CACHE_KEY) || "null")); }
    catch { data = yuraStreamMapDefaults(); }
  }

  if (yuraStreamMapPanel)
    yuraStreamMapPanel.innerHTML = yuraStreamMapMarkup(data);
}

function yuraStreamMapSetNavActive(active) {
  const map = document.querySelector("[data-yura-stream-map-nav='1']");
  if (!map) return;
  if (active) {
    [...document.querySelectorAll("a,button,[data-view]")].forEach(el => {
      if (el === map) return;
      el.classList.remove("active","is-active","selected");
      el.removeAttribute("aria-current");
    });
    map.classList.add("active");
    map.setAttribute("aria-current","page");
  } else {
    map.classList.remove("active","is-active","selected");
    map.removeAttribute("aria-current");
  }
}

function yuraShowStreamMapView(pushHistory=true) {
  if (yuraLevelsPanel) yuraHideLevelsView(false);

  const host = yuraLevelsFindMainHost();
  if (!host) {
    window.setTimeout(() => yuraShowStreamMapView(pushHistory), 120);
    return;
  }

  yuraStreamMapEnsureStyle();
  yuraStreamMapHost = host;

  if (!yuraStreamMapPanel) {
    yuraStreamMapHiddenChildren = [...host.children].map(el => ({el,display:el.style.display}));
    yuraStreamMapHiddenChildren.forEach(x => x.el.style.display = "none");

    const panel = document.createElement("div");
    panel.id = "yura-stream-map-native-view";
    panel.innerHTML = yuraStreamMapMarkup(yuraStreamMapDefaults());
    host.appendChild(panel);
    yuraStreamMapPanel = panel;

    yuraStreamMapLoad();
  }

  yuraStreamMapSetNavActive(true);

  if (pushHistory) {
    const url = new URL(window.location.href);
    url.searchParams.set("yuraView","streammap");
    history.pushState({yuraView:"streammap"},"",url);
  }
}

function yuraHideStreamMapView(updateHistory=true) {
  if (yuraStreamMapPanel) {
    yuraStreamMapPanel.remove();
    yuraStreamMapPanel = null;
  }

  yuraStreamMapHiddenChildren.forEach(x => {
    if (x?.el) x.el.style.display = x.display || "";
  });
  yuraStreamMapHiddenChildren = [];
  yuraStreamMapHost = null;
  yuraStreamMapSetNavActive(false);

  if (updateHistory) {
    const url = new URL(window.location.href);
    url.searchParams.delete("yuraView");
    history.replaceState({},"",url);
  }
}

// Public navigation is defined once in index.html. The former runtime-generated
// Levels/Mapa buttons could hide the active view and break mobile navigation.
// LEVEL remains available in Ranking (GAINS / LEVEL / POINTS).
function yuraOpenStreamMap() {
  if (!streamMapView) return;
  yuraStreamMapEnsureStyle();
  if (!yuraStreamMapPanel) {
    const panel = document.createElement("div");
    panel.id = "yura-stream-map-native-view";
    panel.innerHTML = yuraStreamMapMarkup(yuraStreamMapDefaults());
    streamMapView.appendChild(panel);
    yuraStreamMapPanel = panel;
    yuraStreamMapLoad();
  }
}

// URL navigation, historic ?yuraView links, and browser back/forward are
// handled by route-navigation.js after the nested ranking and Pokémon tabs load.
switchView("about");
