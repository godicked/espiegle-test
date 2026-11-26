/**
 * pagefind.worker.js — exécute Pagefind hors du thread principal.
 *
 * Le calcul d'une recherche (WASM) peut durer plusieurs secondes sur un mot
 * fréquent : dans un worker, la page reste réactive et une recherche dépassée
 * s'interrompt en terminant le worker (voir src/lib/pagefind.js).
 *
 * Messages reçus : { id, base, requete, options, nbDonnees, pages }
 * Réponse : { id, total, filters, donnees, pages } ou { id, erreur }, précédée, si
 * des fragments sont demandés, de { id, progression: { faits, total } } : une fois
 * le calcul terminé (faits = 0), puis à chaque fragment téléchargé.
 * pages (si demandé) : nombre de pages trouvées par livre (voir compterPages),
 * null si la table des pages est indisponible.
 */
import { correspondAuTerme, termesRequete, phrasesRequete, LANGUE_INDEX } from './normalisation.js'
import { TRANCHES_PAGES } from './tranches'

// Pagefind lit `document` et `window` à l'initialisation (langue de la page,
// ici celle de l'index, et origine) : absents dans un worker, l'accès lèverait une ReferenceError.
globalThis.document = { querySelector: () => ({ getAttribute: () => LANGUE_INDEX }) }
globalThis.window = undefined

let chargement = null

/**
 * Classement : par défaut Pagefind favorise peu les mots exacts (« loup » faisait
 * remonter « loupl », « loupz » avant « loup »). Une forte similarité de terme
 * classe d'abord les tranches où le mot cherché apparaît tel quel : les quelques
 * fragments chargés par carte de résultat sont alors les plus exacts.
 */
const CLASSEMENT = { termSimilarity: 10 }

function chargerPagefind(base) {
  chargement ??= import(/* @vite-ignore */ `${base}/pagefind/pagefind.js`)
    .then(async pf => {
      await pf.options({ baseUrl: `${base}/`, ranking: CLASSEMENT })
      await pf.init()
      return pf
    })
  return chargement
}

/**
 * Table des pages (indexRecherche.ts) : identifiant de tranche → { livre, bornes },
 * bornes[p] = position dans `content` du premier mot de la page p de la tranche
 * (longueur : nombre de pages + 1). null si elle ne peut pas être chargée.
 */
let tablePages = null
function chargerTablePages(base) {
  tablePages ??= fetch(`${base}/pagefind/${TRANCHES_PAGES}`)
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() })
    .then(({ livres, tranches }) => new Map(Object.entries(tranches).map(([hash, [livre, , ...longueurs]]) => {
      const bornes = [0]
      for (const l of longueurs) bornes.push(bornes.at(-1) + l)
      return [hash, { livre: livres[livre], bornes }]
    })))
    .catch(e => { console.warn('[recherche] table des pages indisponible', e); return null })
  return tablePages
}

const hashTranche = id => id.slice(id.indexOf('_') + 1)

/**
 * Nombre de pages trouvées par livre, sans télécharger de fragment : chaque
 * résultat Pagefind (une tranche) donne les positions des mots trouvés (`words`),
 * la table des pages les répartit entre ses pages.
 * Plusieurs termes : Pagefind ne dit pas quel terme est à quelle position. On
 * cherche alors chaque terme seul, dans les livres trouvés, et une page compte si
 * chaque terme y a une position, comme pour les extraits (extraitsParPage).
 * Phrase entre guillemets : Pagefind n'en renvoie que la première occurrence par
 * tranche. On cherche chaque mot exact seul ("mot" : toutes ses positions) et une
 * page compte si une occurrence de la phrase y commence (mots aux positions x, x+1…).
 */
async function compterPages(pf, base, requete, resultats, options) {
  const table = await chargerTablePages(base)
  if (!table) return null
  const termes = termesRequete(requete)
  const phrase = /^\s*".+"\s*$/.test(requete) ? phrasesRequete(requete)[0] : null
  const mots = phrase ?? termes
  let listes = [new Map(resultats.map(r => [r.id, r.words]))]
  if (mots.length > 1) {
    const trouves = [...new Set(resultats.map(r => table.get(hashTranche(r.id))?.livre).filter(Boolean))]
    const optionsTermes = { ...options, filters: { ...options.filters, livre: { any: trouves } } }
    listes = await Promise.all(mots.map(async t =>
      new Map((await pf.search(phrase ? `"${t}"` : t, optionsTermes)).results.map(r => [r.id, r.words]))))
  }
  const pages = {}
  for (const { id } of resultats) {
    const tranche = table.get(hashTranche(id))
    if (!tranche) continue
    const { livre, bornes } = tranche
    const positions = listes.map(l => l.get(id) ?? [])
    const dansPage = (x, p) => x >= bornes[p] && x < bornes[p + 1]
    const suites = phrase && positions.map(ps => new Set(ps))
    let n = 0
    for (let p = 0; p + 1 < bornes.length; p++) {
      const trouvee = phrase
        ? positions[0].some(x => dansPage(x, p) && suites.every((s, j) => s.has(x + j)))
        : positions.every(ps => ps.some(x => dansPage(x, p)))
      if (trouvee) n++
    }
    pages[livre] = (pages[livre] ?? 0) + n
  }
  return pages
}

/**
 * Pagefind se rabat, pour un mot absent de l'index, sur son plus long préfixe
 * présent (voir correspondAuTerme). Un repli touche toute la recherche : on le
 * détecte sur le premier résultat.
 */
function correspondanceValide(requete, premier) {
  const contenu = premier.content.split(' ')
  const trouves = premier.locations.map(p => contenu[p] ?? '')
  return termesRequete(requete).every(t => trouves.some(m => correspondAuTerme(t, m)))
}

self.onmessage = async ({ data: { id, base, requete, options, nbDonnees, pages } }) => {
  try {
    const pf = await chargerPagefind(base)
    if (pages) chargerTablePages(base)   // téléchargée pendant la recherche
    const recherche = await pf.search(requete, options)
    const n = Math.max(1, nbDonnees)
    const aCharger = recherche.results.slice(0, n)
    // Avancement réel du téléchargement des fragments (le calcul, lui, ne se mesure pas)
    const total = nbDonnees > 0 ? aCharger.length : 0
    let faits = 0
    if (total) self.postMessage({ id, progression: { faits, total } })
    const donnees = await Promise.all(aCharger.map(r => r.data().then(d => {
      if (total) self.postMessage({ id, progression: { faits: ++faits, total } })
      return d
    })))
    if (donnees.length && !correspondanceValide(requete, donnees[0])) {
      self.postMessage({ id, total: 0, filters: {}, donnees: [], pages: pages ? {} : undefined })
      return
    }
    self.postMessage({
      id,
      total: recherche.results.length,
      filters: recherche.filters,
      donnees: donnees.slice(0, nbDonnees),
      pages: pages ? await compterPages(pf, base, requete, recherche.results, options) : undefined,
    })
  } catch (e) {
    self.postMessage({ id, erreur: String(e?.message ?? e) })
  }
}
