/* JD Facturation – v3 (local-only)
   - Devis + factures, enregistrement automatique
   - Numérotation continue attribuée à l'émission (pas de trou)
   - Statuts : brouillon → émise/envoyé → payée / accepté / refusé / annulée
   - Factures émises verrouillées
   - Vrai PDF (html2pdf), Gmail pré-rempli
   - Tableau de bord CA encaissé (URSSAF), impayés, retards
   - Livre des recettes CSV, sauvegarde JSON
*/

const $ = (id)=>document.getElementById(id);

const STORAGE_KEY      = "jd.billing.v2";
const LEGACY_DRAFT_KEY = "jd.billing.draft";
const HISTORY_PAGE_SIZE = 50;
const DEFAULT_VAT_MENTION = "TVA non applicable, art. 293 B du CGI";
const DEFAULT_LATE_FEE = "trois fois le taux d'intérêt légal";
const BACKUP_REMINDER_DAYS = 7;

const DEFAULTS = {
  settings: {
    brand: "Jeune Designer Studio",
    legalName: "",
    status: "Entrepreneur individuel – Micro-entreprise (Micro-BNC)",
    siret: "",
    ape: "",
    email: "",
    phone: "",
    address: "",
    vatMode: "exempt",
    vatRate: 20,
    vatMention: DEFAULT_VAT_MENTION,
    payTerms: "",
    iban: "",
    bic: "",
    holder: "",
    urssafRate: "",
    taxVL: "",
    declFreq: "month",
    capMicro: 77700,
    capVat: 37500,
    capVatHigh: 41250,
    payDelay: 30,
    quoteValidity: 30,
    lateFee: "",
    recoveryFee: "40 €",
    footer: ""
  },
  template: {
    subject: "{type} {no} — {client}",
    body:
`Bonjour {client},

Veuillez trouver ci-joint votre {type} n° {no} du {date}.
Montant : {total}
{echeance}

Cordialement,
{brand}`
  },
  counters: { quote: 1, invoice: 1 }, // legacy (v2)
  seq: {},                            // dernier numéro émis par "type-année"
  seqInit: false,
  history: [],
  clients: [],
  lastExportAt: null,
  currentId: null
};

const TYPE_LABEL = { quote: "Devis", invoice: "Facture", credit: "Avoir" };
const TYPE_PREFIX = { quote: "DEV", invoice: "FAC", credit: "AV" };
function docLabel(d){
  if(d.type==="invoice" && d.kind==="deposit") return "Facture d'acompte";
  return TYPE_LABEL[d.type] || "Document";
}

let store = loadStore();
let doc = null;
let currentRoute = "dashboard";
let saveTimer = null;
let previewTimer = null;
let historyPage = 0;
let payTargetId = null;
let clientModalFromEditor = false;
let clientEditingId = null;

// init() est appelé tout en bas du fichier, une fois toutes les constantes définies

/* =========================================================
   Init
========================================================= */
function init(){
  // Topbar
  $("btnExport").addEventListener("click", exportJSON);
  $("importFile").addEventListener("change", importJSON);

  // Navigation
  document.querySelectorAll("[data-route]").forEach(b=> b.addEventListener("click", ()=> route(b.dataset.route)));
  document.querySelectorAll("[data-route-go]").forEach(b=> b.addEventListener("click", ()=> route(b.dataset.routeGo)));
  document.querySelectorAll("[data-new]").forEach(b=> b.addEventListener("click", ()=> newDoc(b.dataset.new)));

  // Mobile menu
  const overlay = $("overlay");
  const closeMenu = ()=>{ document.body.classList.remove("menu-open"); overlay.hidden = true; };
  $("btnMenu").addEventListener("click", ()=>{
    if(document.body.classList.contains("menu-open")) closeMenu();
    else { document.body.classList.add("menu-open"); overlay.hidden = false; }
  });
  overlay.addEventListener("click", closeMenu);
  document.querySelectorAll(".nav__item, .sidebar [data-new]").forEach(el=> el.addEventListener("click", ()=>{
    if(window.matchMedia("(max-width: 860px)").matches) closeMenu();
  }));

  // Mobile preview toggle
  $("btnTogglePreview").addEventListener("click", ()=>{
    const right = document.querySelector(".editor__right");
    right.classList.toggle("mob-visible");
    $("btnTogglePreview").textContent = right.classList.contains("mob-visible") ? "▲ Masquer l'aperçu" : "Voir l'aperçu ▼";
    fitPreview();
  });

  initEditor();
  initHistory();
  initClients();
  initSettings();
  initPayModal();

  // Raccourcis clavier
  document.addEventListener("keydown", e=>{
    if((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase()==="s"){
      e.preventDefault();
      if(currentRoute==="editor"){ flushSave(true); toast("Enregistré ✅","ok"); }
    }
    if(e.key==="Escape"){ closeClientModal(); closePayModal(); }
  });

  // Sauvegarde avant fermeture
  window.addEventListener("beforeunload", ()=> flushSave());
  document.addEventListener("visibilitychange", ()=>{ if(document.hidden) flushSave(); });

  // Retour / suivant
  window.addEventListener("popstate", e=>{
    route(e.state?.route || hashRoute() || "dashboard", {push:false});
  });

  // Totaux à jour (après migration)
  store.history.forEach(syncEntry);

  // Document courant
  const cur = store.currentId && findEntry(store.currentId);
  doc = cur ? structuredClone(cur.data) : emptyDoc("invoice");

  // Route initiale
  let r = hashRoute();
  if(r==="quote" || r==="invoice"){
    if(!cur || cur.data.type!==r) doc = emptyDoc(r);
    r = "editor";
  }
  if(!["dashboard","editor","history","clients","settings"].includes(r)) r = "dashboard";
  history.replaceState({route:r}, "", "#"+r);
  route(r, {push:false});
}

function hashRoute(){ return window.location.hash.slice(1); }

/* =========================================================
   Routing
========================================================= */
function route(name, {push=true}={}){
  if(currentRoute==="editor" && name!=="editor") flushSave();
  currentRoute = name;
  if(push && hashRoute()!==name) history.pushState({route:name}, "", "#"+name);

  document.querySelectorAll(".view").forEach(v=>v.classList.remove("is-active"));
  document.querySelectorAll(".nav__item").forEach(b=>{
    const active = b.dataset.route===name || (name==="editor" && b.dataset.new===doc?.type && doc?.status==="draft");
    b.classList.toggle("is-active", !!active);
  });

  if(name==="editor"){
    $("view-editor").classList.add("is-active");
    syncEditorToUI();
    const isNew = doc.status==="draft" && !findEntry(doc.id);
    const title = isNew ? (doc.type==="quote" ? "Nouveau devis" : "Nouvelle facture")
                        : `${docLabel(doc)} ${doc.docNo || "(brouillon)"}`;
    setPageTitle(title, "Enregistrement automatique");
  } else if(name==="history"){
    $("view-history").classList.add("is-active");
    setPageTitle("Historique", "Tous tes devis & factures");
    renderHistory();
  } else if(name==="clients"){
    $("view-clients").classList.add("is-active");
    setPageTitle("Clients", "Carnet d'adresses");
    renderClients();
  } else if(name==="settings"){
    $("view-settings").classList.add("is-active");
    setPageTitle("Paramètres", "Tes mentions légales + modèle d'email");
    syncSettingsToUI();
  } else {
    $("view-dashboard").classList.add("is-active");
    setPageTitle("Tableau de bord", "Vue d'ensemble");
    renderDashboard();
  }
  window.scrollTo({top:0});
}

function setPageTitle(title, meta){
  $("pageTitle").textContent = title;
  $("pageMeta").textContent = meta || "";
}

/* =========================================================
   Store + migration
========================================================= */
function loadStore(){
  let s;
  try{
    const raw = localStorage.getItem(STORAGE_KEY);
    s = deepMerge(structuredClone(DEFAULTS), raw ? JSON.parse(raw) : {});
  }catch(e){
    console.warn("store load error", e);
    s = structuredClone(DEFAULTS);
  }
  migrate(s);
  try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); }catch(e){}
  return s;
}

function migrate(s){
  if(!Array.isArray(s.history)) s.history = [];
  if(!Array.isArray(s.clients)) s.clients = [];
  if(!s.seq || typeof s.seq!=="object") s.seq = {};
  if(s.settings.recoveryFee==="40 € (si client pro)") s.settings.recoveryFee = "40 €";
  // v3.0 : « IBAN / BIC » dans un seul champ → séparés
  if(s.settings.iban && /BIC/i.test(s.settings.iban)){
    const m = s.settings.iban.match(/BIC\s*:?\s*([A-Z0-9]{8,11})/i);
    if(m && !s.settings.bic) s.settings.bic = m[1].toUpperCase();
    const ib = s.settings.iban.match(/[A-Z]{2}\d{2}(?:\s?[A-Z0-9]){10,32}/i);
    s.settings.iban = ib ? ib[0].trim() : s.settings.iban.replace(/[—-]?\s*BIC.*$/i,"").trim();
  }

  s.history.forEach(h=>{
    const d = h.data || (h.data = {});
    h.id = h.id || d.id || uid();
    d.id = h.id;
    d.type = d.type || h.type || "invoice";
    d.docNo = d.docNo || h.no || "";
    if(!Array.isArray(d.lines)) d.lines = [];
    if(d.status==="final") d.status = "sent";
    if(!d.status) d.status = "draft";
    // v2 : un document numéroté était déjà transmis au client → émis
    if(d.status==="draft" && d.docNo){ d.status = "sent"; d.issuedAt = d.issuedAt || d.finalizedAt || h.createdAt || null; }
    if(!d.clientType) d.clientType = "particulier";
    if(!Array.isArray(d.reminders)) d.reminders = [];
    h.type = d.type; h.no = d.docNo; h.status = d.status;
    h.updatedAt = h.updatedAt || h.createdAt || new Date().toISOString();
  });

  // Ancien brouillon stocké à part (v2)
  try{
    const raw = localStorage.getItem(LEGACY_DRAFT_KEY);
    if(raw){
      const d = JSON.parse(raw);
      const hasStuff = d && (d.cName || (d.lines||[]).some(l=>toNum(l.price)>0));
      if(hasStuff && !d.docNo){
        d.id = uid(); d.status = "draft";
        s.history.unshift({ id:d.id, type:d.type||"quote", no:"", status:"draft", createdAt:new Date().toISOString(), updatedAt:new Date().toISOString(), client:d.cName||"", total:0, data:d });
      }
      localStorage.removeItem(LEGACY_DRAFT_KEY);
    }
  }catch(e){}

  // Compteurs v2 → séquences par année (une seule fois)
  if(!s.seqInit){
    const y = new Date().getFullYear();
    ["quote","invoice"].forEach(t=>{
      const key = `${t}-${y}`;
      const fromHist = maxSeqInHistory(s.history, t, y);
      const legacy = Math.max(0, toNum(s.counters?.[t]) - 1);
      s.seq[key] = Math.max(s.seq[key]||0, fromHist, legacy);
    });
    s.seqInit = true;
  }
}

function saveStore(){
  try{
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    return true;
  }catch(e){
    console.error(e);
    toast("Impossible d'enregistrer (stockage plein ?) — exporte une sauvegarde", "error");
    return false;
  }
}

function deepMerge(a,b){
  for(const k of Object.keys(b||{})){
    if(b[k] && typeof b[k]==="object" && !Array.isArray(b[k])) a[k] = deepMerge(a[k]&&typeof a[k]==="object"?a[k]:{}, b[k]);
    else a[k] = b[k];
  }
  return a;
}

function findEntry(id){ return store.history.find(h=>h.id===id) || null; }

function syncEntry(h){
  const d = h.data;
  h.type = d.type;
  h.no = d.docNo || "";
  h.date = d.docDate;
  h.client = d.cName || "";
  h.email = d.cEmail || "";
  h.status = d.status;
  h.total = calcTotals(d).total;
}

/* =========================================================
   Documents
========================================================= */
function emptyDoc(type){
  const d = {
    id: uid(),
    type,
    status: "draft",
    docNo: "",
    docDate: todayISO(),
    dueDate: "",
    dueAuto: true,
    cName: "", cEmail: "", cAddress: "",
    clientId: "", clientType: "particulier", clientVat: "",
    vatEnabled: null,
    taxRate: String(store.settings.vatRate ?? 20),
    discount: "0",
    deposit: "0",
    notes: "",
    quoteRef: "",
    kind: "",            // "" | "deposit" (facture d'acompte)
    depositRefs: [],     // n° des factures d'acompte déduites
    creditOf: "", creditRef: "", needsRefund: false, refundedAt: null,
    reminders: [],
    lines: [{ desc:"", qty:1, price:0 }],
    issuedAt: null, sentAt: null, paidAt: null, payMethod: "", cancelledAt: null
  };
  d.dueDate = defaultDue(d);
  return d;
}

function defaultDue(d){
  const days = d.type==="quote" ? toNum(store.settings.quoteValidity||30) : toNum(store.settings.payDelay);
  return addDays(d.docDate || todayISO(), days);
}

function vatOn(d){
  return (d.vatEnabled===null || d.vatEnabled===undefined) ? (store.settings.vatMode||"exempt")==="standard" : !!d.vatEnabled;
}

function isLocked(d){
  if(d.type!=="quote") return d.status!=="draft";
  return ["accepted","refused","cancelled"].includes(d.status);
}

/* Avoirs émis sur une facture */
function creditsFor(inv){
  return store.history.map(h=>h.data).filter(c=> c.type==="credit" && c.creditOf===inv.id && c.status!=="draft" && c.status!=="cancelled");
}
function creditedAmount(inv){
  return round2(creditsFor(inv).reduce((s,c)=>s+calcTotals(c).total,0));
}
/* Ce que le client doit encore payer sur une facture */
function dueAmount(d){
  return round2(Math.max(0, calcTotals(d).remaining - (d.type==="invoice" ? creditedAmount(d) : 0)));
}

function hasContent(d){
  return !!(d.cName||"").trim()
    || !!(d.notes||"").trim()
    || (d.lines||[]).some(l=> toNum(l.price)>0 || (l.desc||"").trim());
}

function isOverdue(d){
  return d.type==="invoice" && d.status==="sent" && !!d.dueDate && d.dueDate < todayISO() && dueAmount(d) > 0;
}

function statusInfo(d){
  if(isOverdue(d)) return { label:"En retard", cls:"late" };
  if(d.type==="credit"){
    if(d.status==="refunded") return { label:"Remboursé", cls:"paid" };
    if(d.status==="sent") return d.needsRefund ? { label:"À rembourser", cls:"sent" } : { label:"Émis", cls:"paid" };
  }
  switch(d.status){
    case "draft":     return { label:"Brouillon", cls:"draft" };
    case "sent":      return d.type==="invoice" ? { label:"À encaisser", cls:"sent" } : { label:"Envoyé", cls:"sent" };
    case "paid":      return { label:"Payée", cls:"paid" };
    case "accepted":  return { label:"Accepté", cls:"paid" };
    case "refused":   return { label:"Refusé", cls:"cancel" };
    case "cancelled": return { label: d.type==="invoice" ? "Annulée" : "Annulé", cls:"cancel" };
    default:          return { label:d.status, cls:"draft" };
  }
}
function statusBadge(d){
  const s = statusInfo(d);
  return `<span class="badge badge--${s.cls}">${escapeHTML(s.label)}</span>`;
}
function typeBadge(t, d){
  if(t==="quote") return `<span class="badge badge--q">Devis</span>`;
  if(t==="credit") return `<span class="badge badge--q">Avoir</span>`;
  return `<span class="badge badge--i">${d && d.kind==="deposit" ? "Acompte" : "Facture"}</span>`;
}

/* ---------- Numérotation ---------- */
function clientAcronym(name){
  if(!name || !name.trim()) return "";
  return name.normalize("NFD").replace(/[̀-ͯ]/g,"")
    .split(/[^A-Za-z0-9]+/).filter(Boolean)
    .map(w=>w[0]).join("").toUpperCase().slice(0,4);
}

function parseNo(no){
  const m = String(no||"").match(/(\d{4})-(\d+)$/);
  return m ? { year:Number(m[1]), n:Number(m[2]) } : null;
}

function maxSeqInHistory(hist, type, year){
  let max = 0;
  hist.forEach(h=>{
    const d = h.data || {};
    if((d.type||h.type)!==type) return;
    const p = parseNo(d.docNo || h.no);
    if(p && p.year===year) max = Math.max(max, p.n);
  });
  return max;
}

function docYear(d){
  const y = Number(String(d.docDate||"").slice(0,4));
  return y > 2000 ? y : new Date().getFullYear();
}

function formatNo(type, clientName, year, n){
  const prefix = TYPE_PREFIX[type] || "DOC";
  const acro = clientAcronym(clientName);
  const core = `${prefix}-${year}-${String(n).padStart(4,"0")}`;
  return acro ? `${acro}-${core}` : core;
}

function peekNumber(d){
  const y = docYear(d);
  const n = Math.max(store.seq[`${d.type}-${y}`]||0, maxSeqInHistory(store.history, d.type, y)) + 1;
  return formatNo(d.type, d.cName, y, n);
}

function takeNumber(d){
  const y = docYear(d);
  const key = `${d.type}-${y}`;
  const n = Math.max(store.seq[key]||0, maxSeqInHistory(store.history, d.type, y)) + 1;
  store.seq[key] = n;
  return formatNo(d.type, d.cName, y, n);
}

/* ---------- Enregistrement ---------- */
function persistDoc(){
  clearTimeout(saveTimer); saveTimer = null;
  if(!doc) return;
  let h = findEntry(doc.id);
  if(!h){
    if(doc.status==="draft" && !hasContent(doc)){ setSaveStatus("saved"); return; }
    h = { id: doc.id, createdAt: new Date().toISOString() };
    store.history.unshift(h);
  }
  doc.updatedAt = new Date().toISOString();
  h.data = structuredClone(doc);
  h.updatedAt = doc.updatedAt;
  syncEntry(h);
  store.currentId = doc.id;
  if(saveStore()) setSaveStatus("saved");
}

function scheduleSave(){
  setSaveStatus("saving");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persistDoc, 500);
}

function flushSave(force=false){
  if(saveTimer || force) persistDoc();
}

/* Sauvegarde d'un document quelconque (depuis l'historique par ex.) */
function saveDocObj(d){
  if(doc && doc.id===d.id) { doc = d; persistDoc(); }
  else {
    let h = findEntry(d.id);
    if(!h){ h = { id:d.id, createdAt:new Date().toISOString() }; store.history.unshift(h); }
    d.updatedAt = new Date().toISOString();
    h.data = structuredClone(d); h.updatedAt = d.updatedAt; syncEntry(h);
    saveStore();
  }
}

function setSaveStatus(state){
  const el = $("autoSaveStatus");
  el.dataset.state = state;
  el.querySelector(".autoSaveStatus__text").textContent = state==="saving" ? "Enregistrement…" : "Enregistré";
}

/* ---------- Actions sur documents ---------- */
function newDoc(type){
  flushSave();
  if(doc && doc.status==="draft" && !hasContent(doc) && !findEntry(doc.id)){
    doc.type = type;
    if(doc.dueAuto) doc.dueDate = defaultDue(doc);
  } else {
    doc = emptyDoc(type);
  }
  route("editor");
}

function openDoc(id){
  flushSave();
  const h = findEntry(id);
  if(!h) return;
  doc = structuredClone(h.data);
  store.currentId = doc.id; saveStore();
  route("editor");
}

function validateForIssue(d){
  const S = store.settings;
  const missing = [];
  if(!S.legalName) missing.push("nom légal");
  if(!S.siret) missing.push("SIRET");
  if(!S.address) missing.push("adresse");
  if(missing.length) return `Complète d'abord tes Paramètres : ${missing.join(", ")}`;
  if(!(d.cName||"").trim()) return "Nom du client manquant";
  if(d.type!=="quote" && !(d.cAddress||"").trim()) return "Adresse du client manquante (obligatoire sur une facture)";
  if(d.type==="credit"){
    const inv = findEntry(d.creditOf)?.data;
    if(!inv) return "Facture d'origine introuvable";
    const t = calcTotals(d).total;
    if(t<=0) return "Le montant de l'avoir doit être supérieur à 0";
    if(t > round2(calcTotals(inv).total - creditedAmount(inv)) + 0.001) return "L'avoir dépasse le montant restant de la facture";
  }
  if(!(d.lines||[]).some(l=>(l.desc||"").trim())) return "Ajoute au moins une prestation avec une description";
  if(d.dueDate && d.docDate && d.dueDate < d.docDate) return "L'échéance est avant la date du document";
  return "";
}

/* Émet le document courant (attribue le numéro). Renvoie true si émis/déjà émis. */
function ensureIssued(){
  if(doc.status!=="draft") return true;
  const err = validateForIssue(doc);
  if(err){ toast(err, "error"); return false; }

  if(doc.type==="credit"){
    const no = peekNumber(doc);
    if(!confirm(`Émettre l'avoir n° ${no} (${fmtEUR(calcTotals(doc).total)}) sur la facture ${doc.creditRef} ?\n\nIl ne sera plus modifiable.`)) return false;
  }

  if(doc.type==="invoice"){
    // Chronologie : pas de facture datée avant la dernière émise
    const last = store.history
      .filter(h=>h.id!==doc.id && h.data.type==="invoice" && h.data.status!=="draft")
      .map(h=>h.data.docDate).filter(Boolean).sort().pop();
    if(last && doc.docDate < last){
      if(!confirm(`La date (${formatFR(doc.docDate)}) est antérieure à ta dernière facture émise (${formatFR(last)}).\nLes factures doivent rester chronologiques.\n\nOK = mettre la date d'aujourd'hui`)) return false;
      doc.docDate = todayISO();
      if(doc.dueAuto) doc.dueDate = defaultDue(doc);
    }
    const no = peekNumber(doc);
    if(!confirm(`Émettre la facture n° ${no} ?\n\nUne fois émise, elle n'est plus modifiable (obligation légale).\nPour corriger ensuite : Annuler puis Dupliquer.`)) return false;
  }

  doc.docNo = takeNumber(doc);
  doc.status = "sent";
  doc.issuedAt = new Date().toISOString();
  ensureClientSaved(doc);
  persistDoc();
  if(doc.type==="credit") applyCreditToInvoice(doc);
  syncEditorToUI();
  setPageTitle(`${docLabel(doc)} ${doc.docNo}`, "Enregistrement automatique");
  toast(`${docLabel(doc)} n° ${doc.docNo} émis ✅`, "ok");
  return true;
}

/* Un avoir qui couvre tout le reste d'une facture non payée l'annule */
function applyCreditToInvoice(credit){
  const h = findEntry(credit.creditOf);
  if(!h) return;
  const inv = structuredClone(h.data);
  if(inv.status==="sent" && dueAmount(inv) <= 0){
    inv.status = "cancelled";
    inv.cancelledAt = new Date().toISOString();
    inv.cancelledBy = credit.docNo;
    saveDocObj(inv);
  }
}

function createCredit(){
  if(doc.type!=="invoice" || doc.status==="draft") return;
  flushSave();
  const inv = doc;
  const draft = store.history.find(h=>h.data.type==="credit" && h.data.creditOf===inv.id && h.data.status==="draft");
  if(draft){ openDoc(draft.id); toast("Un avoir brouillon existe déjà pour cette facture"); return; }
  const left = round2(calcTotals(inv).total - creditedAmount(inv));
  if(left<=0){ toast("Cette facture est déjà entièrement couverte par des avoirs", "error"); return; }
  const c = duplicateDoc(inv);
  Object.assign(c, {
    type:"credit", kind:"", creditOf: inv.id, creditRef: inv.docNo, creditDate: inv.docDate,
    needsRefund: inv.status==="paid", deposit:"0", depositRefs:[], dueDate:"", dueAuto:false, notes:""
  });
  // Avoir partiel si une partie a déjà été créditée : une seule ligne du montant restant
  if(left < calcTotals(inv).total){
    c.lines = [{ desc:`Avoir sur la facture n° ${inv.docNo}`, qty:1, price: round2(left / (1 + (vatOn(c) ? toNum(c.taxRate)/100 : 0))) }];
    c.discount = "0";
  }
  doc = c;
  persistDoc();
  route("editor");
  toast("Avoir brouillon créé. Ajuste les lignes si l'avoir est partiel.", "ok");
}

function createDepositInvoice(){
  if(doc.type!=="quote") return;
  if(!ensureIssued()) return;
  const t = calcTotals(doc);
  const ans = prompt("Pourcentage d'acompte demandé ?", "30");
  if(ans===null) return;
  const pct = toNum(ans);
  if(pct<=0 || pct>100){ toast("Pourcentage invalide", "error"); return; }
  if(doc.status==="sent"){ doc.status = "accepted"; doc.acceptedAt = new Date().toISOString(); }
  persistDoc();
  const q = doc;
  const inv = emptyDoc("invoice");
  Object.assign(inv, {
    kind:"deposit", quoteRef:q.docNo,
    cName:q.cName, cEmail:q.cEmail, cAddress:q.cAddress, clientId:q.clientId, clientType:q.clientType, clientVat:q.clientVat,
    vatEnabled:q.vatEnabled, taxRate:q.taxRate,
    lines:[{ desc:`Acompte de ${fmtNum(pct)} % sur le devis n° ${q.docNo}`, qty:1, price: round2(t.taxable * pct / 100) }]
  });
  doc = inv;
  persistDoc();
  route("editor");
  toast(`Facture d'acompte (${fmtNum(pct)} %) prête : émets-la pour l'envoyer`, "ok");
}

/* =========================================================
   Relances
========================================================= */
function reminderText(d){
  const S = store.settings;
  const level = (d.reminders||[]).length + 1;
  const amount = fmtEUR(dueAmount(d));
  const late = d.dueDate && d.dueDate < todayISO();
  const ibanLine = S.iban ? `\nRèglement par virement : ${S.iban}${S.bic?` (BIC ${S.bic})`:""}, en indiquant la référence ${d.docNo}.\n` : "";
  const last = (d.reminders||[]).slice(-1)[0];
  const sign = `Cordialement,\n${[legalNameEI(S.legalName), S.brand].filter(Boolean).join(" — ")}`;
  let subject, body;
  if(level===1){
    subject = `Rappel — facture ${d.docNo}`;
    body = `Bonjour ${d.cName},\n\nSauf erreur de ma part, la facture n° ${d.docNo} du ${formatFR(d.docDate)} d'un montant de ${amount} ${late?`arrivait à échéance le ${formatFR(d.dueDate)} et n'a pas encore été réglée`:`arrive à échéance le ${formatFR(d.dueDate)}`}.\n\nVous la trouverez de nouveau en pièce jointe.\n${ibanLine}\nSi le règlement a déjà été effectué, merci de ne pas tenir compte de ce message.\n\n${sign}`;
  } else if(level===2){
    subject = `Deuxième relance — facture ${d.docNo}`;
    body = `Bonjour ${d.cName},\n\nMalgré ma relance du ${formatFR(last?.date)}, la facture n° ${d.docNo} du ${formatFR(d.docDate)} (${amount}), échue le ${formatFR(d.dueDate)}, reste impayée.\n\nMerci de procéder au règlement sous 8 jours. La facture est de nouveau jointe à ce message.\n${ibanLine}\nJe reste disponible si vous rencontrez une difficulté.\n\n${sign}`;
  } else {
    const pro = d.clientType==="pro";
    subject = `Dernière relance avant mise en demeure — facture ${d.docNo}`;
    body = `Bonjour ${d.cName},\n\nLa facture n° ${d.docNo} du ${formatFR(d.docDate)}, d'un montant de ${amount}, demeure impayée depuis le ${formatFR(d.dueDate)}, malgré mes relances précédentes.\n\nSans règlement sous 8 jours, je serai contraint d'engager une procédure de recouvrement. Des pénalités de retard au taux de ${S.lateFee || DEFAULT_LATE_FEE} sont exigibles${pro?`, ainsi que l'indemnité forfaitaire de ${S.recoveryFee || "40 €"} pour frais de recouvrement`:""}.\n${ibanLine}\n${sign}`;
  }
  return { level, subject, body };
}

async function sendReminder(id){
  const isCurrent = doc && doc.id===id;
  const d = isCurrent ? doc : structuredClone(findEntry(id)?.data || null);
  if(!d || d.type!=="invoice" || d.status!=="sent") return;
  const r = reminderText(d);
  const w = window.open(gmailUrl(d.cEmail, r.subject, r.body), "_blank");
  if(!w) toast("Popup bloquée : autorise les popups pour ouvrir Gmail", "error");
  d.reminders = [...(d.reminders||[]), { date: todayISO(), level: r.level }];
  saveDocObj(d);
  if(isCurrent && currentRoute==="editor") syncEditorToUI();
  else if(currentRoute==="history") renderHistory();
  else if(currentRoute==="dashboard") renderDashboard();
  const ok = await makePdf(d);
  toast(`Relance n° ${r.level} prête dans Gmail${ok?" — glisse le PDF téléchargé":""}`, "ok");
}

function deleteDocById(id){
  const h = findEntry(id);
  if(!h) return;
  const d = h.data;
  if(d.type!=="quote" && d.status!=="draft"){ toast("Un document émis ne se supprime pas (obligation légale) : fais un avoir", "error"); return; }
  const label = d.docNo ? `${TYPE_LABEL[d.type]} ${d.docNo}` : `ce brouillon${d.cName?` (${d.cName})`:""}`;
  if(!confirm(`Supprimer ${label} ?`)) return;
  store.history = store.history.filter(x=>x.id!==id);
  if(doc && doc.id===id){ doc = emptyDoc(d.type); clearTimeout(saveTimer); saveTimer=null; }
  saveStore();
  toast("Supprimé");
}

function cancelCurrent(){
  const msg = doc.type==="invoice"
    ? `Annuler la facture ${doc.docNo} ?\n\nElle reste dans l'historique et son numéro n'est pas réutilisé.\nSi le client l'a déjà reçue, le plus propre est d'émettre ensuite une facture d'avoir.`
    : `Annuler le devis ${doc.docNo} ?`;
  if(!confirm(msg)) return;
  doc.status = "cancelled";
  doc.cancelledAt = new Date().toISOString();
  persistDoc(); syncEditorToUI(); toast("Annulé");
}

function setQuoteStatus(status){
  doc.status = status;
  if(status==="accepted") doc.acceptedAt = new Date().toISOString();
  persistDoc(); syncEditorToUI();
  toast(status==="refused" ? "Devis marqué refusé" : "Devis marqué accepté");
}

function reopenQuote(){
  doc.status = "sent";
  persistDoc(); syncEditorToUI(); toast("Devis remis en cours");
}

function duplicateDoc(src){
  const copy = structuredClone(src);
  Object.assign(copy, {
    id: uid(), status:"draft", docNo:"", docDate: todayISO(), dueAuto:true,
    issuedAt:null, sentAt:null, paidAt:null, payMethod:"", cancelledAt:null, acceptedAt:null, quoteRef:"",
    reminders:[], cancelledBy:"", creditOf:"", creditRef:"", needsRefund:false, refundedAt:null, depositRefs:[]
  });
  copy.dueDate = defaultDue(copy);
  return copy;
}

function duplicateCurrent(){
  flushSave();
  doc = duplicateDoc(doc);
  persistDoc();
  route("editor");
  toast("Copie créée (brouillon)");
}

function convertToInvoice(){
  if(doc.type!=="quote") return;
  // Une facture existe déjà pour ce devis ?
  if(doc.docNo){
    const existing = store.history.find(h=>h.data.type==="invoice" && h.data.kind!=="deposit" && h.data.quoteRef===doc.docNo && h.data.status!=="cancelled");
    if(existing){
      if(confirm(`Une facture existe déjà pour ce devis (${existing.data.docNo || "brouillon"}). L'ouvrir ?`)) openDoc(existing.id);
      return;
    }
  }
  if(!ensureIssued()) return;
  doc.status = "accepted";
  doc.acceptedAt = doc.acceptedAt || new Date().toISOString();
  persistDoc();
  const quoteNo = doc.docNo;
  const inv = duplicateDoc(doc);
  inv.type = "invoice";
  inv.kind = "";
  inv.quoteRef = quoteNo;
  inv.dueDate = defaultDue(inv);
  // Déduit les factures d'acompte déjà émises pour ce devis
  const deps = store.history.map(h=>h.data).filter(x=>x.type==="invoice" && x.kind==="deposit" && x.quoteRef===quoteNo && x.status!=="cancelled");
  const issuedDeps = deps.filter(x=>x.status!=="draft");
  if(issuedDeps.length){
    inv.deposit = String(round2(issuedDeps.reduce((s,x)=>s+calcTotals(x).total,0)));
    inv.depositRefs = issuedDeps.map(x=>x.docNo);
  }
  if(deps.length > issuedDeps.length) toast("Attention : une facture d'acompte de ce devis est encore en brouillon", "error");
  doc = inv;
  persistDoc();
  route("editor");
  toast(`Facture brouillon créée depuis le devis ${quoteNo}`, "ok");
}

function ensureClientSaved(d){
  const name = (d.cName||"").trim();
  if(!name) return;
  let c = d.clientId && getClient(d.clientId);
  if(!c) c = (store.clients||[]).find(x=>(x.name||"").trim().toLowerCase()===name.toLowerCase());
  if(c){
    d.clientId = c.id;
    // complète les infos manquantes du carnet
    let changed = false;
    if(!c.email && d.cEmail){ c.email = d.cEmail; changed = true; }
    if(!c.address && d.cAddress){ c.address = d.cAddress; changed = true; }
    if(!c.vat && d.clientVat){ c.vat = d.clientVat; changed = true; }
    if(changed){ c.updatedAt = new Date().toISOString(); saveStore(); }
    return;
  }
  c = { id:uid(), name, email:d.cEmail||"", address:d.cAddress||"", type:d.clientType||"particulier", vat:d.clientVat||"", updatedAt:new Date().toISOString() };
  store.clients.unshift(c);
  d.clientId = c.id;
  saveStore();
}

/* =========================================================
   Éditeur
========================================================= */
const FIELD_MAP = {
  docDate:"docDate", dueDate:"dueDate",
  cName:"cName", cEmail:"cEmail", cAddress:"cAddress", cType:"clientType", cVat:"clientVat",
  taxRate:"taxRate", discount:"discount", deposit:"deposit", notes:"notes"
};

function initEditor(){
  Object.entries(FIELD_MAP).forEach(([id,key])=>{
    $(id).addEventListener("input", ()=>{
      doc[key] = $(id).value;
      if(id==="dueDate") doc.dueAuto = false;
      if(id==="docDate" && doc.dueAuto){ doc.dueDate = defaultDue(doc); $("dueDate").value = doc.dueDate; }
      if(id==="cName" && doc.status==="draft") updateDocNoField();
      if(id==="cType") renderPreview();
      onEdit();
    });
  });

  $("docType").addEventListener("change", ()=>{
    if(doc.status!=="draft"){ $("docType").value = doc.type; return; }
    doc.type = $("docType").value;
    if(doc.dueAuto) doc.dueDate = defaultDue(doc);
    syncEditorToUI();
    onEdit();
  });

  $("vatToggle").addEventListener("change", ()=>{
    doc.vatEnabled = $("vatToggle").checked;
    if(doc.vatEnabled && toNum(doc.taxRate)===0) doc.taxRate = String(store.settings.vatRate ?? 20);
    $("taxRate").value = doc.taxRate;
    $("taxRateField").hidden = !doc.vatEnabled;
    onEdit();
  });

  $("btnAddLine").addEventListener("click", ()=>{
    doc.lines.push({ desc:"", qty:1, price:0 });
    renderLines();
    onEdit();
    const all = $("lines").querySelectorAll('textarea[data-k="desc"]');
    all[all.length-1]?.focus();
  });

  $("presetPick").addEventListener("change", ()=>{
    const v = $("presetPick").value;
    $("presetPick").value = "";
    if(!v) return;
    const p = getPresets().find(x=>x.desc===v);
    if(!p) return;
    // remplace la ligne vide initiale si elle est vierge
    const blank = doc.lines.length===1 && !doc.lines[0].desc && !toNum(doc.lines[0].price);
    if(blank) doc.lines = [];
    doc.lines.push({ desc:p.desc, qty:1, price:p.price });
    renderLines();
    onEdit();
  });

  $("clientPick").addEventListener("change", ()=>{
    const c = getClient($("clientPick").value);
    if(c) applyClientToDoc(c);
  });

  $("btnNewClientShortcut").addEventListener("click", ()=> openClientModal(null, true));
}

function onEdit(){
  schedulePreview();
  scheduleSave();
}

function schedulePreview(){
  clearTimeout(previewTimer);
  previewTimer = setTimeout(renderPreview, 100);
}

function syncEditorToUI(){
  const d = doc;
  const isQ = d.type==="quote";
  $("editorTitle").textContent = docLabel(d);
  $("docType").value = d.type;
  updateDocNoField();
  $("docDate").value = d.docDate || "";
  $("dueField").hidden = d.type==="credit";
  $("dueLabel").textContent = isQ ? "Valable jusqu'au" : "Date limite de paiement";
  $("dueDate").value = d.dueDate || "";

  $("cName").value = d.cName || "";
  $("cEmail").value = d.cEmail || "";
  $("cAddress").value = d.cAddress || "";
  $("cType").value = d.clientType || "particulier";
  $("cVat").value = d.clientVat || "";

  const on = vatOn(d);
  $("vatToggle").checked = on;
  $("taxRate").value = d.taxRate ?? "0";
  $("taxRateField").hidden = !on;
  $("discount").value = d.discount ?? "0";
  $("deposit").value = d.deposit ?? "0";
  $("notes").value = d.notes || "";

  renderClientPick();
  renderPresetPick();
  renderLines();
  renderStatusBar();
  renderActions();
  applyLock();
  renderPreview();
  autosizeAll();
}

function updateDocNoField(){
  const inp = $("docNo");
  if(doc.docNo){
    inp.value = doc.docNo;
    $("docNoHelp").textContent = doc.issuedAt ? `Émis le ${formatFR(doc.issuedAt.slice(0,10))}.` : "";
  } else {
    inp.value = "";
    inp.placeholder = `${peekNumber(doc)} (à l'émission)`;
    $("docNoHelp").textContent = "Attribué automatiquement quand tu télécharges ou envoies le document.";
  }
}

function renderStatusBar(){
  $("docStatus").innerHTML = statusBadge(doc);
  const note = $("lockNote");
  let txt = "";
  const rem = (doc.reminders||[]).length ? ` Relancée ${doc.reminders.length} fois (dernière le ${formatFR(doc.reminders.slice(-1)[0].date)}).` : "";
  const cr = doc.type==="invoice" && doc.status!=="draft" ? creditsFor(doc) : [];
  const crTxt = cr.length ? ` Avoir${cr.length>1?"s":""} : ${cr.map(c=>`${c.docNo} (${fmtEUR(calcTotals(c).total)})`).join(", ")}.` : "";
  if(doc.type==="credit" && doc.status==="draft") txt = `Avoir sur la facture ${doc.creditRef}. Garde toutes les lignes pour annuler la facture entière, ou ajuste-les pour un avoir partiel.`;
  else if(doc.type==="credit" && doc.status==="sent") txt = doc.needsRefund ? "Avoir émis : la facture avait été payée, il faut rembourser le client puis marquer l'avoir remboursé." : "Avoir émis : il vient en déduction de la facture d'origine.";
  else if(doc.type==="credit" && doc.status==="refunded") txt = `Remboursé le ${formatFR(doc.refundedAt)}${doc.payMethod?` (${doc.payMethod})`:""}.`;
  else if(doc.type==="invoice" && doc.status==="sent") txt = (isOverdue(doc)
    ? `Échéance dépassée depuis le ${formatFR(doc.dueDate)} — reste ${fmtEUR(dueAmount(doc))}. Relance le client, puis marque-la payée à réception.`
    : "Facture émise : verrouillée. Marque-la payée quand tu reçois le règlement.") + rem + crTxt;
  else if(doc.status==="paid") txt = `Payée le ${formatFR(doc.paidAt)}${doc.payMethod?` (${doc.payMethod})`:""}.` + crTxt;
  else if(doc.status==="cancelled") txt = (doc.cancelledBy ? `Facture annulée par l'avoir ${doc.cancelledBy}.` : "Document annulé.") + " Utilise « Dupliquer » pour repartir de son contenu.";
  else if(doc.status==="accepted") txt = "Devis accepté.";
  else if(doc.status==="refused") txt = "Devis refusé.";
  else if(doc.type==="quote" && doc.status==="sent") txt = "Devis envoyé : tu peux encore le modifier (même numéro).";
  note.textContent = txt;
  note.hidden = !txt;
  note.classList.toggle("lockNote--late", isOverdue(doc));
}

function applyLock(){
  const locked = isLocked(doc);
  document.querySelectorAll("#view-editor [data-lockable] input, #view-editor [data-lockable] textarea, #view-editor [data-lockable] select, #view-editor [data-lockable] button")
    .forEach(el=>{ if(el.id!=="docNo") el.disabled = locked; });
  // Les lignes sont reconstruites à chaque rendu : on ne fait que verrouiller
  if(locked) document.querySelectorAll("#lines input, #lines textarea, #lines button").forEach(el=> el.disabled = true);
  $("docType").disabled = locked || doc.status!=="draft" || doc.type==="credit";
  document.querySelector("#view-editor .editor__left").classList.toggle("is-locked", locked);
}

function mkBtn(label, cls, fn, title){
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn" + (cls ? " btn--"+cls : "");
  b.textContent = label;
  if(title) b.title = title;
  b.addEventListener("click", fn);
  return b;
}

function renderActions(){
  const L = $("actionsLeft"), R = $("actionsRight");
  L.innerHTML = ""; R.innerHTML = "";
  const t = doc.type, s = doc.status;

  if(s==="draft") L.append(mkBtn("Supprimer","ghost", ()=>{ if(findEntry(doc.id)){ deleteDocById(doc.id); route("editor"); } else { doc = emptyDoc(t); syncEditorToUI(); } }, "Supprimer ce brouillon"));
  if(t==="invoice" && s==="sent" && !(doc.reminders||[]).length && !creditsFor(doc).length) L.append(mkBtn("Annuler","danger", cancelCurrent, "Annuler une facture que le client n'a pas reçue"));
  if(t==="invoice" && (s==="sent" || s==="paid")) L.append(mkBtn("Avoir","ghost", createCredit, "Créer un avoir (annulation totale ou partielle)"));
  if(t==="quote" && s==="sent"){
    L.append(mkBtn("Refusé","ghost", ()=>setQuoteStatus("refused")));
  }
  if(t==="quote" && (s==="refused" || s==="accepted")) L.append(mkBtn("Remettre en cours","ghost", reopenQuote));
  if(s!=="draft" && t!=="credit") L.append(mkBtn("Dupliquer","ghost", duplicateCurrent, "Nouveau brouillon avec le même contenu"));

  if(t==="quote" && s!=="refused" && s!=="cancelled"){
    R.append(mkBtn("Acompte","ghost", createDepositInvoice, "Créer une facture d'acompte (ex : 30 %)"));
    R.append(mkBtn(s==="accepted" ? "Créer la facture" : "Accepté → Facture","ghost", convertToInvoice, "Crée la facture finale à partir de ce devis"));
  }
  if(t==="invoice" && s==="sent") R.append(mkBtn(`Relancer${(doc.reminders||[]).length?` (${doc.reminders.length+1})`:""}`,"ghost", ()=>sendReminder(doc.id), "Ouvre Gmail avec un message de relance + télécharge le PDF"));
  if(t==="invoice" && s==="sent") R.append(mkBtn("Marquer payée","ghost", ()=>openPayModal(doc.id)));
  if(t==="credit" && s==="sent" && doc.needsRefund) R.append(mkBtn("Marquer remboursé","ghost", ()=>openPayModal(doc.id)));
  if(t==="invoice" && s==="paid") R.append(mkBtn("Annuler le paiement","ghost", ()=>{
    if(!confirm("Repasser la facture en « à encaisser » ?")) return;
    doc.status = "sent"; doc.paidAt = null; doc.payMethod = "";
    persistDoc(); syncEditorToUI();
  }));
  R.append(mkBtn(s==="draft" ? "Émettre + PDF" : "PDF", "", downloadPdfFlow, s==="draft" ? "Attribue le numéro et télécharge le PDF" : "Télécharger le PDF"));
  if(s!=="cancelled" && s!=="refused") R.append(mkBtn("Envoyer","accent", sendFlow, "Télécharge le PDF et ouvre Gmail pré-rempli"));
}

/* ---------- Lignes ---------- */
function renderLines(){
  const wrap = $("lines");
  wrap.innerHTML = "";
  if(doc.lines.length===0){
    wrap.innerHTML = `<div class="muted">Aucune ligne. Clique « + Ligne ».</div>`;
    return;
  }
  doc.lines.forEach((ln, idx)=>{
    const el = document.createElement("div");
    el.className = "lineItem";
    el.innerHTML = `
      <div class="lineGrid">
        <div class="field">
          <label>Description</label>
          <textarea data-k="desc" rows="1" placeholder="Ex : Création de logo + déclinaisons">${escapeHTML(ln.desc||"")}</textarea>
        </div>
        <div class="field">
          <label>Qté</label>
          <input data-k="qty" type="number" step="1" min="0" value="${escapeHTML(String(ln.qty ?? 1))}" />
        </div>
        <div class="field">
          <label>Prix unit. (€)</label>
          <input data-k="price" type="number" step="5" min="0" value="${escapeHTML(String(ln.price ?? 0))}" />
        </div>
        <div class="field">
          <label>Total</label>
          <div class="lineTotal" data-total>${fmtEUR(lineTotal(ln))}</div>
        </div>
      </div>
      <div class="lineActions">
        <div class="lineReorder">
          <button class="btnMini" type="button" data-act="up" title="Monter" ${idx===0?"disabled":""}>▲</button>
          <button class="btnMini" type="button" data-act="down" title="Descendre" ${idx===doc.lines.length-1?"disabled":""}>▼</button>
        </div>
        <button class="btnMini" type="button" data-act="dup" title="Dupliquer la ligne">Dupliquer</button>
        <button class="btnMini btnMini--danger" type="button" data-act="del" title="Supprimer la ligne">Supprimer</button>
      </div>`;

    const totalEl = el.querySelector("[data-total]");
    el.querySelectorAll("[data-k]").forEach(inp=>{
      inp.addEventListener("input", ()=>{
        doc.lines[idx][inp.dataset.k] = inp.value;
        totalEl.textContent = fmtEUR(lineTotal(doc.lines[idx]));
        if(inp.tagName==="TEXTAREA") autosize(inp);
        onEdit();
      });
    });
    el.querySelectorAll("[data-act]").forEach(b=> b.addEventListener("click", ()=>{
      const a = b.dataset.act;
      if(a==="up" && idx>0) [doc.lines[idx-1], doc.lines[idx]] = [doc.lines[idx], doc.lines[idx-1]];
      if(a==="down" && idx<doc.lines.length-1) [doc.lines[idx], doc.lines[idx+1]] = [doc.lines[idx+1], doc.lines[idx]];
      if(a==="dup") doc.lines.splice(idx+1, 0, structuredClone(doc.lines[idx]));
      if(a==="del") doc.lines.splice(idx, 1);
      renderLines(); applyLock(); autosizeAll(); onEdit();
    }));
    wrap.appendChild(el);
  });
}

function autosize(t){ if(!t.offsetParent) return; t.style.height = "auto"; t.style.height = (t.scrollHeight+2) + "px"; }
function autosizeAll(){ document.querySelectorAll("#view-editor textarea").forEach(autosize); }

/* Prestations déjà facturées → ajout rapide */
function getPresets(){
  const map = new Map();
  [...store.history].sort((a,b)=> String(a.updatedAt).localeCompare(String(b.updatedAt))).forEach(h=>{
    (h.data.lines||[]).forEach(l=>{
      const desc = (l.desc||"").trim();
      if(desc && desc!=="Prestation") map.set(desc, { desc, price: toNum(l.price) });
    });
  });
  return [...map.values()].reverse().slice(0, 60);
}
function renderPresetPick(){
  const p = getPresets();
  const sel = $("presetPick");
  sel.hidden = p.length===0;
  sel.innerHTML = `<option value="">+ Prestation déjà facturée…</option>` +
    p.map(x=>`<option value="${escapeHTML(x.desc)}">${escapeHTML(x.desc.split("\n")[0].slice(0,60))} — ${fmtEUR(x.price)}</option>`).join("");
}

/* ---------- Totaux ---------- */
function lineTotal(ln){ return round2(toNum(ln.qty) * toNum(ln.price)); }

function calcTotals(d){
  const subtotal = round2((d.lines||[]).reduce((s,ln)=>s+lineTotal(ln),0));
  const discount = Math.min(subtotal, Math.max(0, toNum(d.discount)));
  const taxRate = vatOn(d) ? toNum(d.taxRate) : 0;
  const taxable = round2(subtotal - discount);
  const tax = round2(taxable * taxRate / 100);
  const total = round2(taxable + tax);
  const deposit = Math.max(0, toNum(d.deposit));
  const remaining = round2(Math.max(0, total - deposit));
  return { subtotal, discount, taxable, tax, total, deposit, remaining, taxRate, vat: vatOn(d) };
}

/* =========================================================
   Rendu du document (aperçu + PDF)
========================================================= */
function legalNameEI(n){
  n = (n||"").trim();
  if(!n) return "";
  return /\bEI\b|entrepreneur individuel/i.test(n) ? n : `${n} EI`;
}

function renderDocHTML(d){
  const S = store.settings;
  const t = calcTotals(d);
  const isQ = d.type==="quote";
  const isC = d.type==="credit";
  const pro = d.clientType==="pro";
  const no = d.docNo || peekNumber(d);
  const title = docLabel(d);

  const brandMeta = [S.email, S.phone].filter(Boolean).join("  •  ");
  const emitter = [
    legalNameEI(S.legalName),
    S.brand && S.brand!==S.legalName ? S.brand : "",
    S.address,
    S.siret ? `SIRET : ${S.siret}` : ""
  ].filter(Boolean).join("\n");
  const client = [
    d.cName,
    d.cAddress,
    pro && d.clientVat ? `SIREN / TVA : ${d.clientVat}` : "",
    d.cEmail
  ].filter(Boolean).join("\n");

  const dueTxt = d.dueDate ? formatFR(d.dueDate) : (d.docDue || "");
  const metaLines = [
    `Date : ${formatFR(d.docDate) || "—"}`,
    dueTxt && !isC ? (isQ ? `Valable jusqu'au : ${dueTxt}` : `Échéance : ${d.dueDate && d.dueDate===d.docDate ? "à réception" : dueTxt}`) : "",
    isC && d.creditRef ? `Réf. facture : ${d.creditRef}${d.creditDate?` du ${formatFR(d.creditDate)}`:""}` : "",
    !isQ && !isC && d.quoteRef ? `Réf. devis : ${d.quoteRef}` : ""
  ].filter(Boolean).map(x=>`<div class="docType__date">${escapeHTML(x)}</div>`).join("");

  let stamp = "";
  if(!d.docNo) stamp = `<div class="docStamp docStamp--draft">Brouillon — n° provisoire</div>`;
  else if(d.status==="refunded") stamp = `<div class="docStamp docStamp--paid">Remboursé le ${escapeHTML(formatFR(d.refundedAt))}${d.payMethod?` · ${escapeHTML(d.payMethod)}`:""}</div>`;
  else if(d.status==="paid") stamp = `<div class="docStamp docStamp--paid">Acquittée le ${escapeHTML(formatFR(d.paidAt))}${d.payMethod?` · ${escapeHTML(d.payMethod)}`:""}</div>`;
  else if(d.status==="cancelled") stamp = `<div class="docStamp docStamp--cancel">${isQ?"Annulé":"Annulée"}</div>`;

  const rows = (d.lines||[]).filter(ln=> (ln.desc||"").trim() || toNum(ln.price)).map(ln=>`
      <div class="docTableRow">
        <div class="desc">${escapeHTML(ln.desc||"")}</div>
        <div class="right">${fmtNum(toNum(ln.qty))}</div>
        <div class="right">${fmtEUR(toNum(ln.price))}</div>
        <div class="right">${fmtEUR(lineTotal(ln))}</div>
      </div>`).join("");

  const tl = [];
  if(t.discount>0 || t.vat) tl.push(`<div class="totalsLine"><span>${t.vat?"Total HT":"Sous-total"}${t.discount>0&&t.vat?" avant remise":""}</span><span>${fmtEUR(t.subtotal)}</span></div>`);
  if(t.discount>0) tl.push(`<div class="totalsLine"><span>Remise</span><span>− ${fmtEUR(t.discount)}</span></div>`);
  if(t.vat) tl.push(`<div class="totalsLine"><span>TVA ${fmtNum(t.taxRate)} %</span><span>${fmtEUR(t.tax)}</span></div>`);
  const totalLabel = t.vat ? "Total TTC" : "Total";
  if(t.deposit>0){
    tl.push(`<div class="totalsLine"><strong>${totalLabel}</strong><strong>${fmtEUR(t.total)}</strong></div>`);
    const depLabel = (d.depositRefs||[]).length ? `Acompte${d.depositRefs.length>1?"s":""} versé${d.depositRefs.length>1?"s":""} (fact. ${d.depositRefs.join(", ")})` : "Acompte versé";
    tl.push(`<div class="totalsLine"><span>${escapeHTML(depLabel)}</span><span>− ${fmtEUR(t.deposit)}</span></div>`);
    tl.push(`<div class="totalsLine totalsLine--grand"><span>${isQ?"Reste à payer":"Net à payer"}</span><span>${fmtEUR(t.remaining)}</span></div>`);
  } else {
    const grand = isC ? "Montant de l'avoir" : isQ ? totalLabel : (t.vat ? "Net à payer TTC" : "Net à payer");
    tl.push(`<div class="totalsLine totalsLine--grand"><span>${grand}</span><span>${fmtEUR(t.total)}</span></div>`);
  }
  const vatMention = !t.vat ? `<div class="docVatMention">${escapeHTML(S.vatMention || DEFAULT_VAT_MENTION)}</div>` : "";

  // Conditions
  const cond = [];
  if(isC){
    cond.push(`Avoir émis en annulation${d.creditRef?` (totale ou partielle) de la facture n° ${d.creditRef}`:""}${d.creditDate?` du ${formatFR(d.creditDate)}`:""}.`);
    cond.push(d.needsRefund ? "Ce montant vous sera remboursé par virement." : "Ce montant vient en déduction de la facture d'origine.");
  } else if(isQ){
    if(dueTxt) cond.push(`Devis valable jusqu'au ${dueTxt}.`);
    if(S.payTerms) cond.push(`Moyens de paiement : ${S.payTerms}.`);
  } else {
    const dueSentence = d.dueDate
      ? (d.dueDate===d.docDate ? "Paiement à réception de facture." : `Paiement à effectuer au plus tard le ${formatFR(d.dueDate)}.`)
      : "";
    if(dueSentence) cond.push(dueSentence);
    if(S.payTerms) cond.push(`Moyens de paiement : ${S.payTerms}.`);
    if(S.iban) cond.push(`Virement : IBAN ${S.iban}${S.bic?` — BIC ${S.bic}`:""}${S.holder?` — ${S.holder}`:""}`);
    cond.push(`En cas de retard de paiement, pénalités au taux de ${S.lateFee || DEFAULT_LATE_FEE}, exigibles dès le lendemain de l'échéance.`);
    if(pro){
      cond.push(`Indemnité forfaitaire pour frais de recouvrement : ${S.recoveryFee || "40 €"} (art. L441-10 du Code de commerce).`);
      cond.push("Pas d'escompte pour paiement anticipé.");
    }
  }

  // QR code de virement (norme EPC, lu par les applis bancaires)
  let pay = "";
  if(d.type==="invoice" && !["paid","cancelled"].includes(d.status) && t.remaining>0 && validIban(S.iban)){
    const src = qrDataUrl(epcPayload(d, t.remaining));
    if(src) pay = `
      <div class="docPay">
        <img class="docPay__qr" src="${src}" alt="QR code de paiement">
        <div class="docPay__txt">
          <div class="docPay__title">Payer par virement</div>
          <div>Scannez ce QR code avec l'application de votre banque : IBAN, montant (${fmtEUR(t.remaining)}) et référence sont pré-remplis.</div>
        </div>
      </div>`;
  }

  const sign = isQ ? `
      <div class="docSign">
        <div class="docSign__box">
          <div class="docSign__title">Bon pour accord</div>
          <div class="docSign__text">Date, signature et mention manuscrite « Bon pour accord »</div>
        </div>
      </div>` : "";

  const footer = [
    [S.brand, legalNameEI(S.legalName)].filter(Boolean).join(" — "),
    S.status,
    [S.siret ? `SIRET ${S.siret}` : "", S.ape ? `APE ${S.ape}` : ""].filter(Boolean).join("  •  "),
    S.footer
  ].filter(Boolean).join("\n");

  return `
    <div class="doc">
      <div class="docHeader">
        <div class="docBrand">
          <img src="./crayonjd.svg" alt="" onerror="this.style.display='none'">
          <div>
            <div class="docBrand__name">${escapeHTML(S.brand || S.legalName || "—")}</div>
            <div class="docBrand__meta">${escapeHTML(brandMeta)}</div>
          </div>
        </div>
        <div class="docType">
          <div class="docType__title${title.length>10?" docType__title--long":""}">${escapeHTML(title)}</div>
          <div class="docType__no">N° ${escapeHTML(no)}</div>
          ${metaLines}
          ${stamp}
        </div>
      </div>

      <div class="docBlock">
        <div class="docBox">
          <div class="docBox__title">Émetteur</div>
          <div class="docBox__text">${escapeHTML(emitter)}</div>
        </div>
        <div class="docBox">
          <div class="docBox__title">${isQ ? "Client" : "Facturé à"}</div>
          <div class="docBox__text">${escapeHTML(client || "—")}</div>
        </div>
      </div>

      <div class="docTable">
        <div class="docTableHead">
          <div>Désignation</div><div class="right">Qté</div><div class="right">Prix unit.</div><div class="right">Montant</div>
        </div>
        ${rows || `<div class="docTableRow"><div class="desc">—</div><div class="right">—</div><div class="right">—</div><div class="right">—</div></div>`}
      </div>

      <div class="docTotals">
        <div>
          <div class="totalsBox">${tl.join("")}</div>
          ${vatMention}
        </div>
      </div>

      ${d.notes ? `<div class="docNotes">${escapeHTML(d.notes)}</div>` : ``}

      ${cond.length ? `<div class="docConditions"><div class="docConditions__title">Conditions</div>${cond.map(c=>`<div>${escapeHTML(c)}</div>`).join("")}</div>` : ""}

      ${pay}

      ${sign}

      <div class="docFooter">${escapeHTML(footer)}</div>
    </div>`;
}

/* ---------- QR code EPC ---------- */
function cleanIban(s){ return String(s||"").replace(/\s+/g,"").toUpperCase(); }
function validIban(s){
  const i = cleanIban(s);
  if(!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(i)) return false;
  const r = (i.slice(4) + i.slice(0,4)).replace(/[A-Z]/g, c=> String(c.charCodeAt(0)-55));
  let m = 0;
  for(const ch of r) m = (m*10 + Number(ch)) % 97;
  return m===1;
}
function epcPayload(d, amount){
  const S = store.settings;
  const name = (S.holder || S.legalName || S.brand || "").slice(0,70);
  return ["BCD","002","1","SCT",
    (S.bic||"").replace(/\s/g,"").toUpperCase(),
    name, cleanIban(S.iban), `EUR${toNum(amount).toFixed(2)}`,
    "", "", `Facture ${d.docNo || peekNumber(d)}`.slice(0,140)
  ].join("\n");
}
function qrDataUrl(text){
  try{
    if(typeof qrcode==="undefined") return "";
    qrcode.stringToBytes = qrcode.stringToBytesFuncs["UTF-8"];
    const q = qrcode(0, "M");
    q.addData(text, "Byte");
    q.make();
    return q.createDataURL(4, 0);
  }catch(e){ console.warn("QR", e); return ""; }
}

function fitPreview(){
  const wrap = document.querySelector(".docWrap"), paper = $("docPaper");
  if(!wrap || !paper || !wrap.clientWidth) return;
  const cs = getComputedStyle(wrap);
  const avail = wrap.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  paper.style.zoom = String(Math.min(1, avail / 794));
}
window.addEventListener("resize", ()=> fitPreview());

function renderPreview(){
  clearTimeout(previewTimer);
  if(!doc) return;
  $("docPaper").innerHTML = renderDocHTML(doc);
  fitPreview();
  const t = calcTotals(doc);
  $("totalsPill").textContent = `Total : ${fmtEUR(t.total)}`;
}

/* =========================================================
   PDF + Email
========================================================= */
function pdfFilename(d){
  const base = `${docLabel(d).replace("'"," ")} ${d.docNo||"brouillon"}${d.cName?` - ${d.cName}`:""}`;
  return base.replace(/[\\/:*?"<>|]+/g, "-").trim() + ".pdf";
}

async function makePdf(d){
  const holder = document.createElement("div");
  holder.className = "docPaper docPaper--export";
  holder.innerHTML = renderDocHTML(d);
  try{
    if(typeof html2pdf==="undefined") throw new Error("html2pdf indisponible");
    if(document.fonts && document.fonts.ready) await document.fonts.ready;
    await html2pdf().set({
      margin: 0,
      filename: pdfFilename(d),
      image: { type:"jpeg", quality:0.96 },
      html2canvas: { scale:2, useCORS:true, backgroundColor:"#ffffff", logging:false },
      jsPDF: { unit:"mm", format:"a4", orientation:"portrait" },
      pagebreak: { mode:["css","legacy"], avoid:[".docTableRow",".docTotals",".docSign",".docConditions",".docBlock",".docPay"] }
    }).from(holder).save();
    return true;
  }catch(e){
    console.error("PDF error", e);
    printFallback(d);
    return false;
  }
}

function printFallback(d){
  const w = window.open("", "_blank");
  if(!w){ toast("PDF impossible et popup bloquée : autorise les popups", "error"); return; }
  const css = new URL("./document.css", location.href).href;
  const base = new URL("./", location.href).href;
  w.document.open();
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><base href="${base}"><title>${escapeHTML(pdfFilename(d))}</title>
    <link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
    <link rel="stylesheet" href="${css}">
    <style>html,body{margin:0;background:#fff}@page{size:A4;margin:0}.docPaper{width:210mm}</style>
    </head><body><div class="docPaper docPaper--export">${renderDocHTML(d)}</div>
    <script>window.onload=function(){(document.fonts?document.fonts.ready:Promise.resolve()).then(function(){setTimeout(function(){window.print()},200)})}<\/script>
    </body></html>`);
  w.document.close();
  toast("Choisis « Enregistrer en PDF » dans la fenêtre d'impression");
}

async function downloadPdfFlow(){
  if(!ensureIssued()) return;
  toast("Génération du PDF…");
  const ok = await makePdf(doc);
  if(ok) toast("PDF téléchargé ✅", "ok");
}

async function downloadPdfFor(id){
  const h = findEntry(id);
  if(!h) return;
  toast("Génération du PDF…");
  const ok = await makePdf(h.data);
  if(ok) toast("PDF téléchargé ✅", "ok");
}

function buildEmail(d){
  const t = calcTotals(d);
  const isQ = d.type==="quote";
  const vars = {
    type: docLabel(d).toLowerCase(),
    no: d.docNo || "",
    date: formatFR(d.docDate) || "",
    client: d.cName || "",
    total: fmtEUR(t.deposit>0 ? t.remaining : t.total),
    echeance: d.type==="credit" ? `Cet avoir porte sur la facture n° ${d.creditRef}.` : d.dueDate ? (isQ ? `Ce devis est valable jusqu'au ${formatFR(d.dueDate)}.` : (d.dueDate===d.docDate ? "Paiement à réception." : `Merci de procéder au règlement avant le ${formatFR(d.dueDate)}.`)) : "",
    brand: store.settings.brand || ""
  };
  const fill = (str)=> String(str||"").replace(/\{(type|no|date|client|total|echeance|brand)\}/g, (_,k)=> vars[k] ?? "");
  // {type} en début de phrase/objet → majuscule
  const subject = fill(store.template.subject).replace(/^./, c=>c.toUpperCase());
  const body = fill(store.template.body).replace(/\n{3,}/g, "\n\n");
  return { to: d.cEmail || "", subject, body };
}

function gmailUrl(to, subject, body){
  return "https://mail.google.com/mail/?view=cm&fs=1"
    + `&to=${encodeURIComponent(to||"")}`
    + `&su=${encodeURIComponent(subject||"")}`
    + `&body=${encodeURIComponent(body||"")}`;
}

async function sendFlow(){
  if(!doc.cEmail && !confirm("Pas d'email client renseigné. Continuer quand même ?")) return;
  if(!ensureIssued()) return;
  const email = buildEmail(doc);
  // Ouverture immédiate (avant toute attente) pour éviter le blocage de popup
  const w = window.open(gmailUrl(email.to, email.subject, email.body), "_blank");
  if(!w) toast("Popup bloquée : autorise les popups pour ouvrir Gmail", "error");
  doc.sentAt = doc.sentAt || new Date().toISOString();
  persistDoc();
  const ok = await makePdf(doc);
  if(ok) toast("PDF téléchargé ✅ Glisse-le dans le mail Gmail", "ok");
}

/* =========================================================
   Paiement
========================================================= */
function initPayModal(){
  $("payModalClose").addEventListener("click", closePayModal);
  $("payModal").addEventListener("click", e=>{ if(e.target===$("payModal")) closePayModal(); });
  $("btnConfirmPay").addEventListener("click", ()=>{
    const h = findEntry(payTargetId);
    const d = (doc && doc.id===payTargetId) ? doc : (h ? structuredClone(h.data) : null);
    if(!d) return closePayModal();
    const date = $("payDate").value || todayISO();
    if(d.type==="credit"){ d.status = "refunded"; d.refundedAt = date; }
    else { d.status = "paid"; d.paidAt = date; }
    d.payMethod = $("payMethod").value;
    saveDocObj(d);
    closePayModal();
    if(currentRoute==="editor") syncEditorToUI();
    else if(currentRoute==="history") renderHistory();
    else renderDashboard();
    toast(`${d.type==="credit"?"Remboursé":"Payée"} le ${formatFR(date)} ✅`, "ok");
  });
}
function openPayModal(id){
  const h = findEntry(id);
  const d = (doc && doc.id===id) ? doc : h?.data;
  if(!d) return;
  payTargetId = id;
  $("payModalTitle").textContent = `${d.type==="credit"?"Remboursement":"Paiement"} — ${d.docNo}`;
  $("payDate").value = todayISO();
  const last = store.history.map(x=>x.data).filter(x=>x.status==="paid" && x.payMethod).sort((a,b)=>String(a.paidAt).localeCompare(String(b.paidAt))).pop();
  $("payMethod").value = last?.payMethod || "Virement";
  $("payModal").hidden = false;
}
function closePayModal(){ $("payModal").hidden = true; payTargetId = null; }

/* =========================================================
   Historique
========================================================= */
function initHistory(){
  $("historyFilter").addEventListener("change", ()=>{ historyPage=0; renderHistory(); });
  $("historyStatus").addEventListener("change", ()=>{ historyPage=0; renderHistory(); });
  $("historySearch").addEventListener("input",  ()=>{ historyPage=0; renderHistory(); });
  $("btnLedger").addEventListener("click", exportLedgerCSV);
  $("btnLedger2").addEventListener("click", exportLedgerCSV);
}

function sortedHistory(){
  return [...store.history].sort((a,b)=>{
    const da = a.data.docDate||"", db = b.data.docDate||"";
    if(da!==db) return db.localeCompare(da);
    return String(b.createdAt||"").localeCompare(String(a.createdAt||""));
  });
}

function matchStatus(d, f){
  switch(f){
    case "draft": return d.status==="draft";
    case "unpaid": return d.type==="invoice" && d.status==="sent";
    case "late": return isOverdue(d);
    case "paid": return d.status==="paid" || d.status==="refunded";
    case "pending": return d.type==="quote" && d.status==="sent";
    case "cancelled": return d.status==="cancelled" || d.status==="refused" || d.type==="credit";
    default: return true;
  }
}

function renderHistory(){
  const type = $("historyFilter").value;
  const st = $("historyStatus").value;
  const q = ($("historySearch").value || "").trim().toLowerCase();

  const filtered = sortedHistory().filter(h=>{
    const d = h.data;
    if(type!=="all" && d.type!==type) return false;
    if(!matchStatus(d, st)) return false;
    if(!q) return true;
    return [d.docNo, d.cName, d.cEmail, ...(d.lines||[]).map(l=>l.desc)].some(x=>(x||"").toLowerCase().includes(q));
  });

  const sum = round2(filtered.reduce((s,h)=>s+toNum(h.total),0));
  $("historyCount").textContent = filtered.length ? `${filtered.length} document${filtered.length>1?"s":""} • ${fmtEUR(sum)}` : "Clique un document pour l'ouvrir.";
  $("historyEmpty").style.display = filtered.length ? "none" : "block";

  const table = $("historyTable");
  table.innerHTML = "";
  if(!filtered.length){ renderHistoryPager(0,0); return; }

  const totalPages = Math.ceil(filtered.length / HISTORY_PAGE_SIZE);
  historyPage = Math.min(historyPage, totalPages-1);
  const rows = filtered.slice(historyPage*HISTORY_PAGE_SIZE, (historyPage+1)*HISTORY_PAGE_SIZE);

  const head = document.createElement("div");
  head.className = "thead";
  head.innerHTML = `<div>Date</div><div>Type / statut</div><div>Client</div><div class="cell--right">Total</div><div>Numéro</div><div class="cell--right">Actions</div>`;
  table.appendChild(head);

  rows.forEach(h=>{
    const d = h.data;
    const r = document.createElement("div");
    r.className = "trow" + (isOverdue(d) ? " trow--late" : "");
    r.innerHTML = `
      <div>${escapeHTML(formatFR(d.docDate) || "")}</div>
      <div class="badges">${typeBadge(d.type, d)} ${statusBadge(d)}</div>
      <div>${escapeHTML(d.cName || "—")}</div>
      <div class="cell--right">${fmtEUR(toNum(h.total))}</div>
      <div class="mono">${escapeHTML(d.docNo || "—")}</div>
      <div class="rowActions"></div>`;
    r.addEventListener("click", ()=> openDoc(h.id));

    const acts = r.querySelector(".rowActions");
    const add = (label, title, fn, cls="")=>{
      const b = document.createElement("button");
      b.className = "btnMini" + (cls?" "+cls:""); b.textContent = label; b.title = title;
      b.addEventListener("click", e=>{ e.stopPropagation(); fn(); });
      acts.appendChild(b);
    };
    if(d.type==="invoice" && d.status==="sent") add("Payée ✓", "Marquer comme payée", ()=> openPayModal(h.id), "btnMini--ok");
    if(isOverdue(d)) add("Relancer", "Relance par Gmail + PDF", ()=> sendReminder(h.id));
    if(d.type==="credit" && d.status==="sent" && d.needsRefund) add("Remboursé ✓", "Marquer comme remboursé", ()=> openPayModal(h.id), "btnMini--ok");
    if(d.status!=="draft") add("PDF", "Télécharger le PDF", ()=> downloadPdfFor(h.id));
    if(d.type!=="credit") add("Dup.", "Dupliquer en brouillon", ()=>{ flushSave(); doc = duplicateDoc(d); persistDoc(); route("editor"); toast("Copie créée (brouillon)"); });
    if(d.type==="quote" || d.status==="draft") add("✕", "Supprimer", ()=>{ deleteDocById(h.id); renderHistory(); }, "btnMini--danger");
    table.appendChild(r);
  });

  renderHistoryPager(totalPages, filtered.length);
}

function renderHistoryPager(totalPages, total){
  let pager = $("historyPager");
  if(!pager){
    pager = document.createElement("div");
    pager.id = "historyPager";
    $("historyTable").insertAdjacentElement("afterend", pager);
  }
  pager.innerHTML = "";
  if(totalPages<=1){ pager.hidden = true; return; }
  pager.hidden = false;
  const info = document.createElement("span");
  info.className = "pager__info";
  info.textContent = `${historyPage*HISTORY_PAGE_SIZE+1}–${Math.min((historyPage+1)*HISTORY_PAGE_SIZE,total)} sur ${total}`;
  const prev = document.createElement("button");
  prev.className = "btnMini"; prev.textContent = "← Préc."; prev.disabled = historyPage===0;
  prev.addEventListener("click", ()=>{ historyPage--; renderHistory(); });
  const next = document.createElement("button");
  next.className = "btnMini"; next.textContent = "Suiv. →"; next.disabled = historyPage>=totalPages-1;
  next.addEventListener("click", ()=>{ historyPage++; renderHistory(); });
  pager.append(prev, info, next);
}

/* Livre des recettes (obligatoire en micro-entreprise) */
function exportLedgerCSV(){
  const moves = cashMoves().sort((a,b)=> a.date.localeCompare(b.date));
  if(!moves.length){ toast("Aucune facture payée pour l'instant"); return; }
  const esc = v=> `"${String(v??"").replace(/"/g,'""')}"`;
  const num = n=> toNum(n).toFixed(2).replace(".", ",");
  const lines = [["Date d'encaissement","N° facture","Date facture","Client","Nature de la prestation","Montant encaissé (€)","Mode de règlement"].map(esc).join(";")];
  moves.forEach(({d, date, amount})=>{
    const nature = d.type==="credit" ? `Remboursement — avoir sur facture ${d.creditRef}` : (d.lines||[]).map(l=>(l.desc||"").split("\n")[0]).filter(Boolean).join(" / ");
    lines.push([formatFR(date), d.docNo, formatFR(d.docDate), d.cName, nature, num(amount), d.payMethod||""].map((v,i)=> i===5 ? v : esc(v)).join(";"));
  });
  downloadBlob(new Blob(["﻿"+lines.join("\r\n")], {type:"text/csv;charset=utf-8"}), `livre_des_recettes_${todayISO()}.csv`);
  toast("Livre des recettes exporté ✅", "ok");
}

/* Encaissements (+) et remboursements d'avoirs (−), à leur date */
function cashMoves(){
  const out = [];
  store.history.forEach(h=>{
    const d = h.data;
    // un avoir émis AVANT paiement réduit ce que le client a réellement payé
    if(d.type==="invoice" && d.status==="paid" && d.paidAt){
      const before = creditsFor(d).filter(c=>!c.needsRefund).reduce((s,c)=>s+calcTotals(c).total,0);
      out.push({ d, date:d.paidAt, amount: round2(calcTotals(d).total - before) });
    }
    if(d.type==="credit" && d.status==="refunded" && d.refundedAt) out.push({ d, date:d.refundedAt, amount: -round2(calcTotals(d).total) });
  });
  return out;
}

const MONTHS = ["janvier","février","mars","avril","mai","juin","juillet","août","septembre","octobre","novembre","décembre"];

function renderUrssafCard(sumPaid, p){
  const S = store.settings;
  const card = $("urssafCard");
  const rate = toNum(S.urssafRate), vl = toNum(S.taxVL);
  const quarterly = S.declFreq==="quarter";
  const label = quarterly ? `${p.prevQ.q+1}${p.prevQ.q===0?"er":"e"} trimestre ${p.prevQ.y}` : `${MONTHS[p.prevM.m]} ${p.prevM.y}`;
  const ca = quarterly ? sumPaid((py,pm)=>py===p.prevQ.y && Math.floor(pm/3)===p.prevQ.q) : sumPaid((py,pm)=>py===p.prevM.y && pm===p.prevM.m);
  const caNow = quarterly ? sumPaid((py,pm)=>py===p.y && Math.floor(pm/3)===p.q) : sumPaid((py,pm)=>py===p.y && pm===p.m);
  const cot = round2(Math.max(0,ca) * rate/100), imp = round2(Math.max(0,ca) * vl/100);
  const cotNow = round2(Math.max(0,caNow) * (rate+vl)/100);
  card.innerHTML = `
    <div class="card__title">À déclarer à l'URSSAF</div>
    <div class="muted" style="margin-top:-8px">Période écoulée : <b>${label}</b></div>
    <div class="declGrid">
      <div><span>CA encaissé</span><b>${fmtEUR(ca)}</b></div>
      <div><span>Cotisations${rate?` (${fmtNum(rate)} %)`:""}</span><b>${rate?fmtEUR(cot):"—"}</b></div>
      ${vl?`<div><span>Impôt libératoire (${fmtNum(vl)} %)</span><b>${fmtEUR(imp)}</b></div>`:""}
      <div class="declGrid__total"><span>À payer (estimation)</span><b>${rate?fmtEUR(cot+imp):"—"}</b></div>
    </div>
    <div class="help" style="margin-top:10px">${rate
      ? `Période en cours : ${fmtEUR(caNow)} encaissés, soit environ ${fmtEUR(cotNow)} à mettre de côté.`
      : `Indique ton taux de cotisations dans <a href="#settings" data-go-settings>Paramètres</a> pour voir l'estimation.`}</div>`;
  card.querySelector("[data-go-settings]")?.addEventListener("click", e=>{ e.preventDefault(); route("settings"); });
}

function renderCapsCard(caY, y){
  const S = store.settings;
  const card = $("capsCard");
  const bars = [
    ["Franchise de TVA", toNum(S.capVat), toNum(S.capVatHigh)],
    ["Plafond micro-entreprise", toNum(S.capMicro), 0]
  ].filter(b=>b[1]>0).map(([label, cap, high])=>{
    const pct = Math.min(100, caY/cap*100);
    const cls = pct>=100 ? "bar--over" : pct>=80 ? "bar--warn" : "";
    return `<div class="capRow">
      <div class="row row--space"><span>${label}</span><b>${Math.round(caY/cap*100)} %</b></div>
      <div class="bar ${cls}"><i style="width:${pct.toFixed(1)}%"></i></div>
      <div class="help">${fmtEUR(caY)} / ${fmtEUR(cap)}${high?` · seuil majoré ${fmtEUR(high)}`:""}</div>
    </div>`;
  }).join("");
  card.innerHTML = `<div class="card__title">Plafonds ${y}</div>${bars || `<div class="muted">Renseigne les seuils dans Paramètres.</div>`}`;
}

/* =========================================================
   Tableau de bord
========================================================= */
function renderDashboard(){
  const docs = store.history.map(h=>h.data);
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth();
  const q = Math.floor(m/3);
  const prevM = m===0 ? { y:y-1, m:11 } : { y, m:m-1 };
  const prevQ = q===0 ? { y:y-1, q:3 } : { y, q:q-1 };

  const moves = cashMoves();
  const sumPaid = (fn)=> round2(moves.filter(mv=>{
    const [py,pm] = mv.date.split("-").map(Number);
    return fn(py, pm-1);
  }).reduce((s,mv)=>s+mv.amount,0));

  $("kpiMonth").innerHTML = fmtBig(sumPaid((py,pm)=>py===y && pm===m));
  $("kpiMonthName").textContent = now.toLocaleDateString("fr-FR", {month:"long", year:"numeric"});
  $("kpiPrevMonth").textContent = fmtEUR(sumPaid((py,pm)=>py===prevM.y && pm===prevM.m));
  $("kpiQuarter").textContent = fmtEUR(sumPaid((py,pm)=>py===y && Math.floor(pm/3)===q));
  $("kpiPrevQuarter").textContent = fmtEUR(sumPaid((py,pm)=>py===prevQ.y && Math.floor(pm/3)===prevQ.q));
  $("kpiYear").textContent = fmtEUR(sumPaid((py)=>py===y));

  const unpaid = docs.filter(d=>d.type==="invoice" && d.status==="sent");
  const late = unpaid.filter(isOverdue);
  const pendingQ = docs.filter(d=>d.type==="quote" && d.status==="sent");
  const sumRem = arr=> round2(arr.reduce((s,d)=>s+dueAmount(d),0));
  $("kpiDue").innerHTML = fmtBig(sumRem(unpaid));
  $("kpiDueSub").textContent = unpaid.length ? `${unpaid.length} facture${unpaid.length>1?"s":""} émise${unpaid.length>1?"s":""}` : "Rien en attente";
  $("kpiLate").innerHTML = fmtBig(sumRem(late));
  $("kpiLateSub").textContent = late.length ? `${late.length} facture${late.length>1?"s":""} à relancer` : "Aucun retard 👌";
  $("kpiLate").closest(".miniStat").classList.toggle("miniStat--alert", late.length>0);
  $("kpiQuotes").innerHTML = fmtBig(round2(pendingQ.reduce((s,d)=>s+calcTotals(d).total,0)));
  $("kpiQuotesSub").textContent = pendingQ.length ? `${pendingQ.length} devis envoyé${pendingQ.length>1?"s":""}` : "Aucun devis en attente";

  // Alertes
  const alerts = [];
  const S = store.settings;
  const missing = [!S.legalName&&"nom légal", !S.siret&&"SIRET", !S.address&&"adresse"].filter(Boolean);
  if(missing.length) alerts.push({ cls:"warn", html:`Il manque des mentions obligatoires dans tes Paramètres : <b>${missing.join(", ")}</b>.`, btn:"Compléter", fn:()=>route("settings") });
  late.forEach(d=>{
    const n = (d.reminders||[]).length;
    alerts.push({ cls:"late", html:`Facture <b>${escapeHTML(d.docNo)}</b> — ${escapeHTML(d.cName)} — ${fmtEUR(dueAmount(d))} : échéance dépassée depuis le ${formatFR(d.dueDate)}${n?` · relancée ${n} fois, dernière le ${formatFR(d.reminders[n-1].date)}`:""}.`,
      btns:[["Ouvrir","ghost",()=>openDoc(d.id)],[`Relancer${n?` (${n+1})`:""}`,"accent",()=>sendReminder(d.id)]] });
  });
  const caY = sumPaid((py)=>py===y);
  const capAlert = (cap, label)=>{
    cap = toNum(cap); if(!cap) return;
    const r = caY / cap;
    if(r>=1) alerts.push({ cls:"late", html:`Ton CA ${y} (${fmtEUR(caY)}) <b>dépasse le ${label}</b> (${fmtEUR(cap)}). Renseigne-toi vite sur les conséquences (URSSAF / impots.gouv).`, btn:"Voir", fn:()=>document.getElementById("capsCard").scrollIntoView({behavior:"smooth"}) });
    else if(r>=0.8) alerts.push({ cls:"warn", html:`Ton CA ${y} atteint <b>${Math.round(r*100)} % du ${label}</b> (${fmtEUR(caY)} / ${fmtEUR(cap)}).`, btn:"Voir", fn:()=>document.getElementById("capsCard").scrollIntoView({behavior:"smooth"}) });
  };
  capAlert(S.capVat, "seuil de franchise de TVA");
  capAlert(S.capMicro, "plafond de la micro-entreprise");
  renderUrssafCard(sumPaid, { y, m, q, prevM, prevQ });
  renderCapsCard(caY, y);

  if(store.history.length){
    const days = store.lastExportAt ? Math.floor((Date.now() - new Date(store.lastExportAt))/86400000) : null;
    if(days===null || days>=BACKUP_REMINDER_DAYS){
      alerts.push({ cls:"info", html:`Tes données ne sont enregistrées que dans ce navigateur. Dernière sauvegarde : <b>${days===null?"jamais":`il y a ${days} jours`}</b>.`, btn:"Sauvegarder maintenant", fn:exportJSON });
    }
  }
  const box = $("dashAlerts");
  box.innerHTML = "";
  alerts.forEach(a=>{
    const el = document.createElement("div");
    el.className = `alert alert--${a.cls}`;
    el.innerHTML = `<div>${a.html}</div>`;
    const wrap = document.createElement("div");
    wrap.className = "alert__btns";
    (a.btns || [[a.btn, "ghost", a.fn]]).forEach(([label, cls, fn])=> wrap.appendChild(mkBtn(label, cls, fn)));
    el.appendChild(wrap);
    box.appendChild(el);
  });

  // Récents
  const list = $("recentList");
  list.innerHTML = "";
  const recents = [...store.history].sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0,6);
  $("recentEmpty").style.display = recents.length ? "none" : "block";
  recents.forEach(h=>{
    const d = h.data;
    const el = document.createElement("div");
    el.className = "item";
    el.innerHTML = `
      <div class="item__left">
        <div class="item__title">${docLabel(d)} • ${escapeHTML(d.docNo || "brouillon")} ${statusBadge(d)}</div>
        <div class="item__meta">${escapeHTML(d.cName||"—")} • ${escapeHTML(formatFR(d.docDate)||"")}</div>
      </div>
      <div class="pill">${fmtEUR(toNum(h.total))}</div>`;
    el.addEventListener("click", ()=> openDoc(h.id));
    list.appendChild(el);
  });
}

/* =========================================================
   Clients
========================================================= */
function getClient(id){ return (store.clients||[]).find(c=>c.id===id) || null; }

function initClients(){
  $("clientSearch").addEventListener("input", renderClients);
  $("btnAddClient").addEventListener("click", ()=> openClientModal(null, false));
  $("clientModalClose").addEventListener("click", closeClientModal);
  $("clientModal").addEventListener("click", e=>{ if(e.target===$("clientModal")) closeClientModal(); });

  $("btnSaveClient").addEventListener("click", ()=>{
    const c = {
      id: clientEditingId || uid(),
      name: $("clName").value.trim(),
      email: $("clEmail").value.trim(),
      address: $("clAddress").value.trim(),
      type: $("clType").value,
      vat: $("clVat").value.trim(),
      updatedAt: new Date().toISOString()
    };
    if(!c.name){ toast("Nom du client obligatoire", "error"); return; }
    const i = store.clients.findIndex(x=>x.id===c.id);
    if(i>=0) store.clients[i] = c; else store.clients.unshift(c);
    saveStore();
    const fromEditor = clientModalFromEditor;
    closeClientModal();
    renderClients();
    if(fromEditor && !isLocked(doc)) applyClientToDoc(c);
    toast("Client enregistré", "ok");
  });

  $("btnDeleteClient").addEventListener("click", ()=>{
    if(!clientEditingId) return;
    const c = getClient(clientEditingId);
    if(!confirm(`Supprimer ${c?.name || "ce client"} du carnet ?\n(Ses documents restent dans l'historique.)`)) return;
    store.clients = store.clients.filter(x=>x.id!==clientEditingId);
    saveStore();
    closeClientModal();
    renderClients();
    toast("Client supprimé");
  });
}

function openClientModal(client, fromEditor){
  clientEditingId = client ? client.id : null;
  clientModalFromEditor = !!fromEditor;
  $("clientModalTitle").textContent = client ? "Modifier le client" : "Nouveau client";
  $("clName").value = client?.name || "";
  $("clEmail").value = client?.email || "";
  $("clAddress").value = client?.address || "";
  $("clType").value = client?.type || "particulier";
  $("clVat").value = client?.vat || "";
  $("btnDeleteClient").hidden = !client;
  $("clientModal").hidden = false;
  setTimeout(()=> $("clName").focus(), 30);
}
function closeClientModal(){ $("clientModal").hidden = true; clientEditingId = null; clientModalFromEditor = false; }

function clientBilled(c){
  const name = (c.name||"").trim().toLowerCase();
  return round2(store.history.map(h=>h.data)
    .filter(d=>(d.type==="invoice" || d.type==="credit") && ["sent","paid","refunded"].includes(d.status) && (d.clientId===c.id || (d.cName||"").trim().toLowerCase()===name))
    .reduce((s,d)=>s+(d.type==="credit" ? -1 : 1)*calcTotals(d).total,0));
}

function renderClients(){
  const tbody = document.querySelector("#clientTable tbody");
  const q = ($("clientSearch").value||"").toLowerCase().trim();
  const items = (store.clients||[]).filter(c=> !q || (c.name||"").toLowerCase().includes(q) || (c.email||"").toLowerCase().includes(q))
    .sort((a,b)=>(a.name||"").localeCompare(b.name||"", "fr"));
  tbody.innerHTML = "";
  $("clientEmpty").hidden = items.length!==0;
  items.forEach(c=>{
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><strong>${escapeHTML(c.name||"")}</strong><div class="muted" style="margin-top:4px;white-space:pre-line">${escapeHTML(c.address||"")}</div></td>
      <td>${escapeHTML(c.email||"")}</td>
      <td>${c.type==="pro" ? '<span class="badge badge--q">Pro</span>' : '<span class="badge">Particulier</span>'}</td>
      <td style="text-align:right;white-space:nowrap">${fmtEUR(clientBilled(c))}</td>
      <td style="text-align:right;white-space:nowrap">
        <button class="btn btn--ghost" data-edit type="button">Modifier</button>
        <button class="btn btn--ghost" data-q type="button">Devis</button>
        <button class="btn" data-i type="button">Facture</button>
      </td>`;
    tr.querySelector("[data-edit]").addEventListener("click", ()=> openClientModal(c, false));
    const start = (type)=>{ flushSave(); doc = emptyDoc(type); applyClientToDoc(c, false); route("editor"); };
    tr.querySelector("[data-q]").addEventListener("click", ()=> start("quote"));
    tr.querySelector("[data-i]").addEventListener("click", ()=> start("invoice"));
    tbody.appendChild(tr);
  });
}

function renderClientPick(){
  const pick = $("clientPick");
  const list = [...(store.clients||[])].sort((a,b)=>(a.name||"").localeCompare(b.name||"", "fr"));
  pick.innerHTML = `<option value="">— Choisir un client —</option>` + list.map(c=>`<option value="${escapeHTML(c.id)}">${escapeHTML(c.name||"")}</option>`).join("");
  pick.value = doc.clientId && getClient(doc.clientId) ? doc.clientId : "";
}

function applyClientToDoc(c, sync=true){
  doc.clientId = c.id;
  doc.cName = c.name || "";
  doc.cEmail = c.email || "";
  doc.cAddress = c.address || "";
  doc.clientType = c.type || "particulier";
  doc.clientVat = c.vat || "";
  if(sync && currentRoute==="editor"){ syncEditorToUI(); onEdit(); }
  else scheduleSave();
}

/* =========================================================
   Paramètres
========================================================= */
const SETTINGS_FIELDS = {
  sBrand:"brand", sLegalName:"legalName", sStatus:"status", sSiret:"siret", sApe:"ape",
  sEmail:"email", sPhone:"phone", sAddress:"address", sVatMode:"vatMode", sVatRate:"vatRate",
  sVatMention:"vatMention", sPayDelay:"payDelay", sQuoteValidity:"quoteValidity", sPayTerms:"payTerms",
  sIban:"iban", sBic:"bic", sHolder:"holder", sUrssafRate:"urssafRate", sTaxVL:"taxVL", sDeclFreq:"declFreq",
  sCapMicro:"capMicro", sCapVat:"capVat", sCapVatHigh:"capVatHigh", sLateFee:"lateFee", sRecoveryFee:"recoveryFee", sFooter:"footer"
};
const NUMERIC_SETTINGS = ["vatRate","payDelay","quoteValidity","capMicro","capVat","capVatHigh"];

function initSettings(){
  $("btnSaveSettings").addEventListener("click", ()=>{
    Object.entries(SETTINGS_FIELDS).forEach(([id,key])=>{
      const v = $(id).value.trim();
      store.settings[key] = NUMERIC_SETTINGS.includes(key) ? toNum(v) : v;
    });
    if(!store.settings.vatMention) store.settings.vatMention = DEFAULT_VAT_MENTION;
    if(!store.settings.quoteValidity) store.settings.quoteValidity = 30;
    saveStore();
    syncSettingsToUI();
    if(store.settings.iban && !validIban(store.settings.iban)) toast("Sauvegardé, mais l'IBAN semble incorrect : pas de QR code de paiement", "error");
    else toast("Paramètres sauvegardés ✅", "ok");
  });
  $("btnResetTemplate").addEventListener("click", ()=>{
    store.template = structuredClone(DEFAULTS.template);
    saveStore(); syncSettingsToUI(); toast("Modèle réinitialisé");
  });
  $("btnSaveTemplate").addEventListener("click", ()=>{
    store.template.subject = $("tSubject").value;
    store.template.body = $("tBody").value;
    saveStore(); toast("Modèle sauvegardé ✅", "ok");
  });
}

function syncSettingsToUI(){
  Object.entries(SETTINGS_FIELDS).forEach(([id,key])=>{ $(id).value = store.settings[key] ?? ""; });
  $("tSubject").value = store.template.subject || "";
  $("tBody").value = store.template.body || "";
  const S = store.settings;
  const missing = [!S.legalName&&"nom légal", !S.siret&&"SIRET", !S.address&&"adresse"].filter(Boolean);
  $("settingsCheck").textContent = missing.length ? `Manquant : ${missing.join(", ")}` : "Mentions obligatoires complètes ✓";
}

/* =========================================================
   Export / Import
========================================================= */
function exportJSON(){
  flushSave();
  store.lastExportAt = new Date().toISOString();
  saveStore();
  const data = { ...store, exportedAt: store.lastExportAt, version: 3 };
  downloadBlob(new Blob([JSON.stringify(data,null,2)], {type:"application/json"}), `jd_facturation_export_${todayISO()}.json`);
  toast("Sauvegarde téléchargée ✅ Range-la dans un dossier sûr", "ok");
  if(currentRoute==="dashboard") renderDashboard();
}

async function importJSON(ev){
  const file = ev.target.files?.[0];
  ev.target.value = "";
  if(!file) return;
  try{
    const data = JSON.parse(await file.text());
    const incoming = { history: Array.isArray(data.history) ? data.history : [], clients: Array.isArray(data.clients) ? data.clients : [], seq:{}, counters:data.counters||{}, settings:{}, seqInit:true };
    migrate(incoming);

    const keyOf = h=> h.id || `${h.type}::${h.no}`;
    const map = new Map();
    [...store.history, ...incoming.history].forEach(h=>{
      const k = keyOf(h);
      const a = map.get(k);
      if(!a || String(h.updatedAt||h.createdAt||"") > String(a.updatedAt||a.createdAt||"")) map.set(k, h);
    });
    store.history = [...map.values()];
    store.history.forEach(syncEntry);

    const cmap = new Map();
    [...store.clients, ...incoming.clients].forEach(c=>{ if(c && c.id) cmap.set(c.id, c); });
    store.clients = [...cmap.values()];

    if(data.settings) store.settings = deepMerge(store.settings, data.settings);
    if(data.template) store.template = deepMerge(store.template, data.template);
    if(data.seq) Object.entries(data.seq).forEach(([k,v])=>{ store.seq[k] = Math.max(store.seq[k]||0, toNum(v)); });
    // Les numéros importés repoussent la séquence
    const y = new Date().getFullYear();
    ["quote","invoice"].forEach(t=>{ store.seq[`${t}-${y}`] = Math.max(store.seq[`${t}-${y}`]||0, maxSeqInHistory(store.history, t, y)); });

    saveStore();
    historyPage = 0;
    route(currentRoute==="editor" ? "dashboard" : currentRoute, {push:false});
    toast(`Import OK ✅ ${incoming.history.length} document(s)`, "ok");
  }catch(e){
    console.error(e);
    toast("Import impossible (fichier JSON invalide)", "error");
  }
}

/* =========================================================
   Utils
========================================================= */
let toastTimer;
function toast(msg, type){
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast is-show" + (type ? " toast--"+type : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=> el.classList.remove("is-show"), type==="error" ? 4000 : 2600);
}

function downloadBlob(blob, name){
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(()=> URL.revokeObjectURL(a.href), 1000);
}

function uid(){
  return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ("id-"+Math.random().toString(16).slice(2)+Date.now());
}
function toNum(v){
  const n = Number(String(v??"").replace(",", ".").replace(/\s/g,""));
  return Number.isFinite(n) ? n : 0;
}
function round2(n){ return Math.round((n + Number.EPSILON) * 100) / 100; }
function fmtEUR(n){ return toNum(n).toLocaleString("fr-FR", {style:"currency", currency:"EUR"}); }
function fmtBig(n){
  const s = fmtEUR(n).replace(/\s?€/, "");
  return `${escapeHTML(s)}<span class="cur">€</span>`;
}
function fmtNum(n){ return toNum(n).toLocaleString("fr-FR", {maximumFractionDigits:2}); }
function pad2(n){ return String(n).padStart(2,"0"); }
function todayISO(){ const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`; }
function addDays(iso, days){
  const [y,m,d] = String(iso).split("-").map(Number);
  const dt = new Date(y, (m||1)-1, d||1);
  dt.setDate(dt.getDate() + (Number(days)||0));
  return `${dt.getFullYear()}-${pad2(dt.getMonth()+1)}-${pad2(dt.getDate())}`;
}
function formatFR(iso){
  if(!iso) return "";
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso);
}
function escapeHTML(s){
  return String(s??"")
    .replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
    .replaceAll('"',"&quot;").replaceAll("'","&#039;");
}

/* Démarrage */
init();
