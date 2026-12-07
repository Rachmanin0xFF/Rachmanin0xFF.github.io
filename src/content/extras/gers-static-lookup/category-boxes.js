// Maps an Overture Place record into the 32D Gumbel box embedding
// (../overture-cat-box-embeddings/box_data.js) and shows which categories
// other providers associate with it.

const DATA_URL = '../overture-cat-box-embeddings/box_data.js'
const EXPLORER_URL = '../overture-cat-box-embeddings/'
const EULER_GAMMA = 0.5772156649015329

const PROV_META = {
  meta:         { label: 'Meta',             color: '#2563EB', bg: '#EFF6FF', bd: '#BFDBFE' },
  foursquare:   { label: 'Foursquare',       color: '#D97706', bg: '#FFFBEB', bd: '#FDE68A' },
  microsoft:    { label: 'Microsoft',        color: '#059669', bg: '#ECFDF5', bd: '#A7F3D0' },
  brightquery:  { label: 'BrightQuery',      color: '#7C3AED', bg: '#F5F3FF', bd: '#DDD6FE' },
  alltheplaces: { label: 'OSM (ATP)',        color: '#DC2626', bg: '#FEF2F2', bd: '#FECACA' },
  pinmeto:      { label: 'Google (PinMeTo)', color: '#0891B2', bg: '#ECFEFF', bd: '#A5F3FC' },
}
const PROV_ORDER = ['foursquare', 'meta', 'microsoft', 'brightquery', 'alltheplaces', 'pinmeto']

const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const humanize = s => s ? s[0].toUpperCase() + s.slice(1).replaceAll('_', ' ') : ''
const fmtPct = v => (v * 100).toFixed(1) + '%'
const fmtNum = n => Number(n).toLocaleString('en-US')
const normText = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function normalizeProvider(name) {
  const s = String(name || '').toLowerCase().trim()
  if (!s) return null
  if (s === 'meta' || s.includes('facebook')) return 'meta'
  if (s === 'microsoft' || s.includes('bing')) return 'microsoft'
  if (s === 'foursquare' || s === 'fsq') return 'foursquare'
  if (s === 'brightquery') return 'brightquery'
  if (s === 'alltheplaces' || s === 'openstreetmap' || s === 'osm') return 'alltheplaces'
  if (s === 'pinmeto' || s === 'google') return 'pinmeto'
  return null
}

function provBadge(prov) {
  const s = PROV_META[prov] ?? { label: prov, color: '#4d5f74', bg: '#f4f6fa', bd: '#dfe4ec' }
  return `<span class="cat-prov-badge" style="color:${s.color};background:${s.bg};border-color:${s.bd}">`
    + `<span class="cat-prov-dot" style="background:${s.color}"></span>${esc(s.label)}</span>`
}

function explorerTagHref(fullTag) {
  return `${EXPLORER_URL}#tag=${encodeURIComponent(fullTag)}`
}

let modelPromise = null

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.onload = resolve
    script.onerror = () => reject(new Error(`Could not load ${src}`))
    document.head.appendChild(script)
  })
}

function b64ToBytes(b64) {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer
}

function logAddExp(a, b) {
  return a > b ? a + Math.log1p(Math.exp(b - a)) : b + Math.log1p(Math.exp(a - b))
}

function logSoftplus(u) {
  if (u < -15.0) return u
  if (u > 25.0) return Math.log(u)
  return Math.log(Math.log1p(Math.exp(u)))
}

function buildModel(DATA) {
  const N = DATA.meta.n_tags
  const D = DATA.meta.dim
  const BETA = DATA.meta.beta
  const TAU = DATA.meta.tau
  const LOG_TAU = Math.log(TAU)
  const PROVIDERS = DATA.meta.providers

  const zMin = new Float32Array(b64ToBytes(DATA.z_min_b64))
  const zMax = new Float32Array(b64ToBytes(DATA.z_max_b64))
  const logVol = new Float32Array(b64ToBytes(DATA.log_vol_b64))
  const volPct = new Float32Array(b64ToBytes(DATA.vol_pct_b64))

  const tags = DATA.tags.map((t, id) => {
    const prov = PROVIDERS[t[0]]
    const raw = t[1]
    const shortRaw = raw.includes('>') ? raw.split('>').pop().trim() : raw
    return {
      id,
      prov,
      raw,
      shortRaw,
      normShort: normText(shortRaw),
      normRaw: normText(raw),
      full: `${prov}:${raw}`,
      support: t[2],
      ovf: t[3] || '',
    }
  })

  const byOvf = new Map()
  for (const t of tags) {
    if (!t.ovf) continue
    let list = byOvf.get(t.ovf)
    if (!list) {
      list = []
      byOvf.set(t.ovf, list)
    }
    list.push(t)
  }
  for (const list of byOvf.values()) list.sort((a, b) => b.support - a.support)

  const empAdj = Array.from({ length: N }, () => new Map())
  if (DATA.emp) {
    const ea = new Int32Array(b64ToBytes(DATA.emp.a_b64))
    const eb = new Int32Array(b64ToBytes(DATA.emp.b_b64))
    const epab = new Int16Array(b64ToBytes(DATA.emp.pab_b64))
    const epba = new Int16Array(b64ToBytes(DATA.emp.pba_b64))
    const ecnt = new Int32Array(b64ToBytes(DATA.emp.cnt_b64))
    for (let i = 0; i < DATA.emp.n; i++) {
      const a = ea[i], b = eb[i]
      const pAB = epab[i] / 1000, pBA = epba[i] / 1000, c = ecnt[i]
      empAdj[a].set(b, [pAB, pBA, c])
      empAdj[b].set(a, [pBA, pAB, c])
    }
  }

  function boxLogVolume(minArr, maxArr, offset = 0) {
    let s = 0
    const shift = 2.0 * EULER_GAMMA * BETA
    for (let d = 0; d < D; d++) {
      const u = (maxArr[offset + d] - minArr[offset + d] - shift) / TAU
      s += LOG_TAU + logSoftplus(u)
    }
    return s
  }

  function intersectTags(idList) {
    const outMin = new Float32Array(D)
    const outMax = new Float32Array(D)
    const invBeta = 1.0 / BETA
    for (let d = 0; d < D; d++) {
      let accMin = zMin[idList[0] * D + d] * invBeta
      let accMax = -zMax[idList[0] * D + d] * invBeta
      for (let k = 1; k < idList.length; k++) {
        accMin = logAddExp(accMin, zMin[idList[k] * D + d] * invBeta)
        accMax = logAddExp(accMax, -zMax[idList[k] * D + d] * invBeta)
      }
      outMin[d] = BETA * accMin
      outMax[d] = -BETA * accMax
    }
    return { min: outMin, max: outMax, logVol: boxLogVolume(outMin, outMax, 0) }
  }

  function queryBox(qMin, qMax, qLogVol) {
    const pOtherGivenQ = new Float32Array(N)
    const pQGivenOther = new Float32Array(N)
    const iou = new Float32Array(N)
    const invBeta = 1.0 / BETA
    const shift = 2.0 * EULER_GAMMA * BETA
    const invTau = 1.0 / TAU

    const qMinB = new Float32Array(D)
    const qMaxNB = new Float32Array(D)
    for (let d = 0; d < D; d++) {
      qMinB[d] = qMin[d] * invBeta
      qMaxNB[d] = -qMax[d] * invBeta
    }

    for (let i = 0; i < N; i++) {
      const off = i * D
      let lvi = 0
      for (let d = 0; d < D; d++) {
        const imin = BETA * logAddExp(qMinB[d], zMin[off + d] * invBeta)
        const imax = -BETA * logAddExp(qMaxNB[d], -zMax[off + d] * invBeta)
        const u = (imax - imin - shift) * invTau
        lvi += LOG_TAU + logSoftplus(u)
      }
      const p1 = Math.exp(Math.min(-1e-7, lvi - qLogVol))
      const p2 = Math.exp(Math.min(-1e-7, lvi - logVol[i]))
      pOtherGivenQ[i] = p1
      pQGivenOther[i] = p2
      iou[i] = (p1 * p2) / (p1 + p2 - p1 * p2 + 1e-12)
    }
    return { pOtherGivenQ, pQGivenOther, iou }
  }

  function singleBox(id) {
    const off = id * D
    return {
      min: zMin.subarray(off, off + D),
      max: zMax.subarray(off, off + D),
      logVol: logVol[id],
    }
  }

  return { N, D, tags, byOvf, empAdj, volPct, singleBox, intersectTags, queryBox }
}

async function getModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      if (!window.BOX_EXPLORER_DATA) await loadScript(DATA_URL)
      if (!window.BOX_EXPLORER_DATA) throw new Error('Box embedding data was not initialized.')
      return buildModel(window.BOX_EXPLORER_DATA)
    })().catch(err => {
      modelPromise = null
      throw err
    })
  }
  return modelPromise
}

/** Extract ordered source providers and candidate Overture categories from a place's properties. */
function inspectPlace(p) {
  const sources = Array.isArray(p.sources) ? p.sources : []
  const catProvs = []
  const allProvs = []
  const rawDatasets = []

  for (const s of sources) {
    const label = s.dataset || s.provider || ''
    if (label && label.toLowerCase() !== 'overture' && !rawDatasets.includes(label)) rawDatasets.push(label)
    const prov = normalizeProvider(s.provider) || normalizeProvider(s.dataset)
    if (!prov) continue
    const prop = String(s.property || '')
    if (!prop || prop.startsWith('/categories') || prop.startsWith('/taxonomy') || prop.startsWith('/basic_category')) {
      if (!catProvs.includes(prov)) catProvs.push(prov)
    }
    if (!allProvs.includes(prov)) allProvs.push(prov)
  }
  const providers = [...catProvs, ...allProvs.filter(x => !catProvs.includes(x))]

  const primaryCat = p.categories?.primary || p.taxonomy?.primary || p.basic_category || ''
  const categories = []
  const addCat = (id, role) => {
    if (!id || categories.some(c => c.id === id)) return
    categories.push({ id, role })
  }
  addCat(p.categories?.primary, 'primary')
  addCat(p.taxonomy?.primary, 'primary')
  addCat(p.basic_category, 'basic')
  for (const alt of (p.categories?.alternate ?? [])) addCat(alt, 'alternate')
  if (Array.isArray(p.taxonomy?.hierarchy)) {
    for (let i = p.taxonomy.hierarchy.length - 1; i >= 0; i--) {
      addCat(p.taxonomy.hierarchy[i], 'hierarchy')
    }
  }

  return { providers, rawDatasets, primaryCat, categories }
}

function pickBestTagFor(list, ovfId) {
  if (!list.length) return null
  const target = normText(ovfId)
  const exact = list.filter(t => t.normShort === target || t.normRaw === target)
  return (exact.length ? exact : list)[0]
}

/** Resolve anchor box(es) in the model for a place. */
function resolveAnchors(model, info) {
  // Find the first covered category (preferring primary/basic over hierarchy fallback).
  let matchedCat = null
  let catTags = []
  for (const c of info.categories) {
    const list = model.byOvf.get(c.id)
    if (list && list.length) {
      matchedCat = c
      catTags = list
      break
    }
  }

  if (!matchedCat) {
    return { matchedCat: null, sourceAnchors: [], fallbackAnchors: [], altAnchors: [] }
  }

  // Prefer tags from this place's actual source provider(s).
  const sourceAnchors = []
  for (const prov of info.providers) {
    const provTags = catTags.filter(t => t.prov === prov)
    const best = pickBestTagFor(provTags, matchedCat.id)
    if (best) sourceAnchors.push({ tag: best, reason: 'source', catId: matchedCat.id })
  }

  // Fallback anchors across other providers that map to the same Overture category.
  const fallbackAnchors = []
  const seenProv = new Set(sourceAnchors.map(a => a.tag.prov))
  for (const prov of PROV_ORDER) {
    if (seenProv.has(prov)) continue
    const provTags = catTags.filter(t => t.prov === prov)
    const best = pickBestTagFor(provTags, matchedCat.id)
    if (best) fallbackAnchors.push({ tag: best, reason: 'ovf', catId: matchedCat.id })
  }
  fallbackAnchors.sort((a, b) => b.tag.support - a.tag.support)

  // Alternate categories on this place that also exist in the model.
  const altAnchors = []
  for (const c of info.categories) {
    if (c.id === matchedCat.id || c.role === 'hierarchy') continue
    const list = model.byOvf.get(c.id)
    if (!list || !list.length) continue
    let best = null
    for (const prov of info.providers) {
      const hit = pickBestTagFor(list.filter(t => t.prov === prov), c.id)
      if (hit) { best = hit; break }
    }
    if (!best) best = pickBestTagFor(list, c.id)
    if (best && !sourceAnchors.some(a => a.tag.id === best.id) && !fallbackAnchors.some(a => a.tag.id === best.id)) {
      altAnchors.push({ tag: best, reason: c.role, catId: c.id })
    }
  }

  return { matchedCat, sourceAnchors, fallbackAnchors, altAnchors }
}

function classifyRelation(pOther, pQuery, iou) {
  if (iou >= 0.45) return { label: 'Near match', cls: 'match' }
  if (pOther >= 0.35 && pOther > pQuery * 1.35) return { label: 'Broader', cls: 'broader' }
  if (pQuery >= 0.35 && pQuery > pOther * 1.35) return { label: 'Narrower', cls: 'narrower' }
  return { label: 'Overlap', cls: 'overlap' }
}

/** Render the Provider categories tab inside `container`. */
export async function renderCategoryTab(container, r) {
  const p = r.record?.properties ?? {}
  container.innerHTML = `<section class="card"><p class="loading">`
    + `<span class="spinner" aria-hidden="true"></span>`
    + `<span>Loading 32D category box embeddings (8,661 tags across 6 providers)…</span>`
    + `</p></section>`

  let model
  try {
    model = await getModel()
  } catch (err) {
    console.error(err)
    container.innerHTML = `<section class="card"><h2>Provider categories</h2>`
      + `<p class="error">Couldn't load the category box embeddings (${esc(err.message)}).</p>`
      + `<p class="muted">Expected <code>${esc(DATA_URL)}</code> alongside this page.</p></section>`
    return
  }

  const info = inspectPlace(p)
  const resolved = resolveAnchors(model, info)

  if (!resolved.matchedCat) {
    const catLabel = info.primaryCat ? `<code>${esc(info.primaryCat)}</code>` : 'none'
    container.innerHTML = `<section class="card"><h2>Provider categories</h2>`
      + `<p>This place's Overture category (${catLabel}) doesn't have enough cross-provider matches in the `
      + `<a href="${EXPLORER_URL}">Category Box Explorer</a> to place it in box space.</p>`
      + `<p class="muted">The embedding covers 8,661 raw tags across 1,903 Overture categories (tags with at least 20 matched places).</p>`
      + `</section>`
    return
  }

  const primaryAnchors = resolved.sourceAnchors.length ? resolved.sourceAnchors : resolved.fallbackAnchors.slice(0, 1)
  const selectableAnchors = [
    ...resolved.sourceAnchors,
    ...(resolved.sourceAnchors.length ? [] : resolved.fallbackAnchors.slice(0, 3)),
    ...resolved.altAnchors.slice(0, 4),
  ]

  // Default anchor: if multiple source providers matched, default to their intersection;
  // otherwise use the single matched source (or highest-support Overture fallback).
  const state = {
    mode: resolved.sourceAnchors.length >= 2 ? 'combined' : 'single',
    anchorId: primaryAnchors[0].tag.id,
    targetProv: 'all',
    sortBy: 'pOther',
    filter: '',
  }

  function activeAnchorIds() {
    if (state.mode === 'combined' && resolved.sourceAnchors.length >= 2) {
      return resolved.sourceAnchors.map(a => a.tag.id)
    }
    return [state.anchorId]
  }

  function activeAnchorProvs() {
    return new Set(activeAnchorIds().map(id => model.tags[id].prov))
  }

  function computeScores() {
    const ids = activeAnchorIds()
    const box = ids.length > 1 ? model.intersectTags(ids) : model.singleBox(ids[0])
    return model.queryBox(box.min, box.max, box.logVol)
  }

  function empiricalFor(otherId) {
    const ids = activeAnchorIds()
    if (ids.length !== 1) return null
    return model.empAdj[ids[0]].get(otherId) || null
  }

  function render() {
    const ids = activeAnchorIds()
    const anchorSet = new Set(ids)
    const anchorProvs = activeAnchorProvs()
    const scores = computeScores()
    const primaryTag = model.tags[ids[0]]

    // Build anchor summary sentence
    const usedFallback = resolved.sourceAnchors.length === 0
    const usedHierarchy = resolved.matchedCat.role === 'hierarchy'
    const sourceNames = info.rawDatasets.length ? info.rawDatasets.join(', ') : 'unknown source'
    let matchNote = ''
    if (!usedFallback && !usedHierarchy) {
      matchNote = `Matched from this place's ${esc(sourceNames)} source and Overture category <code>${esc(resolved.matchedCat.id)}</code>.`
    } else if (usedHierarchy) {
      matchNote = `Overture category <code>${esc(info.primaryCat)}</code> isn't in the model, so this uses parent category <code>${esc(resolved.matchedCat.id)}</code>.`
    } else {
      matchNote = `No direct raw tag for source ${esc(sourceNames)} on <code>${esc(resolved.matchedCat.id)}</code>, so this anchors on the highest-support tag for that Overture category.`
    }

    // Anchor chips (when there are multiple sources or alternate categories)
    let anchorChipsHtml = ''
    if (resolved.sourceAnchors.length >= 2 || selectableAnchors.length > 1) {
      const chips = []
      if (resolved.sourceAnchors.length >= 2) {
        const active = state.mode === 'combined' ? ' active' : ''
        chips.push(`<button type="button" class="cat-chip${active}" data-anchor="combined">`
          + `All matched sources (${resolved.sourceAnchors.length})</button>`)
      }
      for (const a of selectableAnchors) {
        const active = state.mode === 'single' && state.anchorId === a.tag.id ? ' active' : ''
        const suffix = a.reason === 'alternate' ? ` · alt: ${a.catId}` : ''
        chips.push(`<button type="button" class="cat-chip${active}" data-anchor="${a.tag.id}">`
          + `${provBadge(a.tag.prov)}<span>${esc(a.tag.shortRaw)}${esc(suffix)}</span></button>`)
      }
      anchorChipsHtml = `<div class="cat-anchor-bar"><span class="cat-label">Anchor box</span>`
        + `<div class="cat-anchor-chips">${chips.join('')}</div></div>`
    }

    // Active anchor box display
    const anchorDisplay = ids.map(id => {
      const t = model.tags[id]
      return `<a class="cat-anchor-tag" href="${explorerTagHref(t.full)}">`
        + `${provBadge(t.prov)}<strong>${esc(t.raw)}</strong>`
        + `<span class="muted small">(${fmtNum(t.support)} places)</span></a>`
    }).join(' <span class="muted">∩</span> ')

    // Provider filter pills
    const orderedProvs = [
      ...PROV_ORDER.filter(pr => !anchorProvs.has(pr)),
      ...PROV_ORDER.filter(pr => anchorProvs.has(pr)),
    ]
    const pillsHtml = [
      `<button type="button" class="cat-pill${state.targetProv === 'all' ? ' active' : ''}" data-prov="all">All providers</button>`,
      ...orderedProvs.map(pr => {
        const s = PROV_META[pr]
        const active = state.targetProv === pr ? ' active' : ''
        const isSrc = anchorProvs.has(pr) ? ' <span class="cat-src-dot" title="Source provider for this anchor">●</span>' : ''
        return `<button type="button" class="cat-pill${active}" data-prov="${pr}">`
          + `<span class="cat-prov-dot" style="background:${s.color}"></span>${esc(s.label)}${isSrc}</button>`
      }),
    ].join('')

    // Main results area
    let resultsHtml = ''
    if (state.targetProv === 'all') {
      const cards = orderedProvs.map(pr => {
        const isSrc = anchorProvs.has(pr)
        const items = []
        for (let i = 0; i < model.N; i++) {
          if (model.tags[i].prov !== pr || anchorSet.has(i)) continue
          const p1 = scores.pOtherGivenQ[i]
          const p2 = scores.pQGivenOther[i]
          const u = scores.iou[i]
          const emp = empiricalFor(i)
          // Suppress giant unrelated background boxes with ~0% reverse overlap unless directly observed
          if (!emp && u < 0.005 && !(p1 >= 0.25 && p2 >= 0.01)) continue
          if (p1 < 0.02 && u < 0.02) continue
          items.push({ id: i, p1, p2, iou: u, emp, score: u * 0.55 + Math.sqrt(p1 * p2) * 0.45 + (emp ? 0.03 : 0) })
        }
        items.sort((a, b) => b.score - a.score)
        const top = items.slice(0, 5)
        const s = PROV_META[pr]

        const rows = top.length ? top.map(it => {
          const t = model.tags[it.id]
          const rel = classifyRelation(it.p1, it.p2, it.iou)
          const pctW = Math.max(2, Math.round(it.p1 * 100))
          return `<li class="cat-mini-row">
            <div class="cat-mini-top">
              <a class="cat-tag-name" href="${explorerTagHref(t.full)}" title="${esc(t.raw)}">${esc(t.shortRaw)}</a>
              <span class="cat-mini-pct" title="P(target | place) = ${fmtPct(it.p1)}, reverse = ${fmtPct(it.p2)}, overlap = ${fmtPct(it.iou)}">${fmtPct(it.p1)}</span>
            </div>
            <div class="cat-bar-track"><div class="cat-bar-fill" style="width:${pctW}%;background:${s.color}"></div></div>
            <div class="cat-mini-meta">
              <span class="cat-rel ${rel.cls}">${rel.label}</span>
              <span class="muted">rev ${fmtPct(it.p2)} · overlap ${fmtPct(it.iou)}</span>
            </div>
          </li>`
        }).join('') : `<li class="muted small">No close ${esc(s.label)} associations found.</li>`

        return `<div class="cat-prov-card">
          <div class="cat-prov-head">
            <div class="cat-prov-title">
              ${provBadge(pr)}
              ${isSrc ? '<span class="cat-src-label">source</span>' : ''}
            </div>
            <button type="button" class="cat-more-btn" data-prov="${pr}">See all →</button>
          </div>
          <ol class="cat-mini-list">${rows}</ol>
        </div>`
      }).join('')

      resultsHtml = `<div class="cat-grid">${cards}</div>`
    } else {
      const pr = state.targetProv
      const s = PROV_META[pr]
      const q = state.filter.trim().toLowerCase()
      const items = []
      for (let i = 0; i < model.N; i++) {
        const t = model.tags[i]
        if (t.prov !== pr || anchorSet.has(i)) continue
        if (q && !t.raw.toLowerCase().includes(q) && !t.ovf.toLowerCase().includes(q)) continue
        const p1 = scores.pOtherGivenQ[i]
        const p2 = scores.pQGivenOther[i]
        const u = scores.iou[i]
        if (!q && p1 < 0.01 && p2 < 0.05 && u < 0.01) continue
        items.push({ id: i, p1, p2, iou: u })
      }
      if (state.sortBy === 'iou') items.sort((a, b) => b.iou - a.iou)
      else if (state.sortBy === 'pQuery') items.sort((a, b) => b.p2 - a.p2)
      else items.sort((a, b) => b.p1 - a.p1)

      const shown = items.slice(0, 25)
      const anchorDesc = ids.length > 1
        ? `these ${ids.length} source boxes`
        : `this ${PROV_META[primaryTag.prov]?.label ?? primaryTag.prov} place`

      const rowsHtml = shown.length ? shown.map(it => {
        const t = model.tags[it.id]
        const rel = classifyRelation(it.p1, it.p2, it.iou)
        const emp = empiricalFor(it.id)
        const evHtml = emp
          ? `<span class="cat-ev obs" title="Directly observed on ${fmtNum(emp[2])} matched places (empirical ${fmtPct(emp[1])} / ${fmtPct(emp[0])})">Observed (${fmtNum(emp[2])})</span>`
          : `<span class="cat-ev inf" title="No direct matched-place pair in training; inferred from 32D box geometry">Inferred</span>`
        const pctW = Math.max(2, Math.round(it.p1 * 100))
        const pathNote = t.raw !== t.shortRaw ? `<div class="muted small cat-raw-path">${esc(t.raw)}</div>` : ''
        return `<tr>
          <td>
            <a class="cat-tag-name" href="${explorerTagHref(t.full)}">${esc(t.shortRaw)}</a>
            ${pathNote}
          </td>
          <td><span class="cat-rel ${rel.cls}">${rel.label}</span></td>
          <td class="cat-num-cell">
            <div class="cat-num">${fmtPct(it.p1)}</div>
            <div class="cat-bar-track"><div class="cat-bar-fill" style="width:${pctW}%;background:${s.color}"></div></div>
          </td>
          <td class="cat-num-cell"><div class="cat-num">${fmtPct(it.p2)}</div></td>
          <td class="cat-num-cell"><div class="cat-num">${fmtPct(it.iou)}</div></td>
          <td class="nowrap">${evHtml}</td>
        </tr>`
      }).join('') : `<tr><td colspan="6" class="muted">No ${esc(s.label)} categories match${q ? ` "${esc(state.filter)}"` : ''}.</td></tr>`

      resultsHtml = `<div class="cat-detail-head">
        <h3>${esc(s.label)} categories associated with ${esc(anchorDesc)}</h3>
        <div class="cat-controls">
          <input type="search" id="cat-filter" class="cat-search" placeholder="Filter ${esc(s.label)} tags…" value="${esc(state.filter)}" aria-label="Filter provider categories">
          <select id="cat-sort" class="cat-select" aria-label="Sort by">
            <option value="pOther"${state.sortBy === 'pOther' ? ' selected' : ''}>Sort: Place → Tag</option>
            <option value="iou"${state.sortBy === 'iou' ? ' selected' : ''}>Sort: % overlap</option>
            <option value="pQuery"${state.sortBy === 'pQuery' ? ' selected' : ''}>Sort: Tag → Place (narrower)</option>
          </select>
        </div>
      </div>
      <div class="scroll">
        <table class="sources cat-table">
          <thead>
            <tr>
              <th>${esc(s.label)} category</th>
              <th>Relation</th>
              <th title="Chance a place in the anchor box also carries this tag">Place → Tag</th>
              <th title="Chance a place with this tag also falls in the anchor box">Tag → Place</th>
              <th title="32D box intersection over union">Overlap</th>
              <th>Evidence</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>`
    }

    container.innerHTML = `<section class="card cat-anchor-card">
      <div class="cat-card-top">
        <div>
          <h2>Category translations</h2>
          <p class="muted small cat-intro">${matchNote}</p>
        </div>
        <a class="cat-explorer-link" href="${explorerTagHref(primaryTag.full)}">Open in Box Explorer ↗</a>
      </div>
      <div class="cat-anchor-box">${anchorDisplay}</div>
      ${anchorChipsHtml}
      <p class="muted small cat-caveat">
        Public Overture place records include Overture's category and source provider names, not raw source category strings,
        so this maps the place through its source's box for <code>${esc(resolved.matchedCat.id)}</code>.
      </p>
    </section>
    <section class="card">
      <div class="cat-pills" role="tablist" aria-label="Target provider">${pillsHtml}</div>
      ${resultsHtml}
      <p class="attribution cat-foot">
        Computed in your browser from 32D Gumbel box embeddings trained on 27.4M cross-provider place matches.
        <a href="${EXPLORER_URL}">Explore all 8,661 tags and 2D Venn diagrams ↗</a>
      </p>
    </section>`

    // Wire interactions
    container.querySelectorAll('[data-anchor]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.anchor === 'combined') {
          state.mode = 'combined'
        } else {
          state.mode = 'single'
          state.anchorId = Number(btn.dataset.anchor)
        }
        render()
      })
    })
    container.querySelectorAll('[data-prov]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.targetProv = btn.dataset.prov
        state.filter = ''
        render()
      })
    })
    const filterEl = container.querySelector('#cat-filter')
    if (filterEl) {
      filterEl.addEventListener('input', ev => {
        state.filter = ev.target.value
        const pos = filterEl.selectionStart
        render()
        const next = container.querySelector('#cat-filter')
        if (next) {
          next.focus()
          next.setSelectionRange(pos, pos)
        }
      })
    }
    const sortEl = container.querySelector('#cat-sort')
    if (sortEl) {
      sortEl.addEventListener('change', ev => {
        state.sortBy = ev.target.value
        render()
      })
    }
  }

  render()
}
