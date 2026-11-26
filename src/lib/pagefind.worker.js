/**
 * pagefind.worker.js — exécute Pagefind hors du thread principal.
 *
 * Le calcul d'une recherche (WASM) peut durer plusieurs secondes sur un mot
 * fréquent : dans un worker, la page reste réactive et une recherche dépassée
 * s'interrompt en terminant le worker (voir src/lib/pagefind.js).
 *
 * Messages reçus : { id, base, requete, options, nbDonnees }
 * Réponse : { id, total, filters, donnees } ou { id, erreur }, précédée, si des
 * fragments sont demandés, de { id, progression: { faits, total } } : une fois le
 * calcul terminé (faits = 0), puis à chaque fragment téléchargé.
 */
import { correspondAuTerme, termesRequete, LANGUE_INDEX } from './normalisation.js'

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
 * Pagefind se rabat, pour un mot absent de l'index, sur son plus long préfixe
 * présent (voir correspondAuTerme). Un repli touche toute la recherche : on le
 * détecte sur le premier résultat.
 */
function correspondanceValide(requete, premier) {
  const contenu = premier.content.split(' ')
  const trouves = premier.locations.map(p => contenu[p] ?? '')
  return termesRequete(requete).every(t => trouves.some(m => correspondAuTerme(t, m)))
}

self.onmessage = async ({ data: { id, base, requete, options, nbDonnees } }) => {
  try {
    const pf = await chargerPagefind(base)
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
      self.postMessage({ id, total: 0, filters: {}, donnees: [] })
      return
    }
    self.postMessage({ id, total: recherche.results.length, filters: recherche.filters, donnees: donnees.slice(0, nbDonnees) })
  } catch (e) {
    self.postMessage({ id, erreur: String(e?.message ?? e) })
  }
}
