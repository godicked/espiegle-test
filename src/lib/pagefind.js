/**
 * pagefind.js — accès à l'index plein texte depuis le navigateur.
 *
 * L'index est généré au build par src/lib/indexRecherche.ts dans <base>/pagefind/ ;
 * seuls les fragments utiles à une requête sont téléchargés.
 *
 * Pagefind tourne dans un worker (pagefind.worker.js) : une recherche sur un mot
 * fréquent peut durer plusieurs secondes sans figer la page. Le calcul WASM ne
 * s'interrompt pas : quand une requête différente arrive alors que d'autres sont
 * en cours, le worker est terminé et recréé, les recherches dépassées sont rejetées
 * (AbortError). Les fichiers de l'index restent dans le cache HTTP.
 */
import { url } from './url'
import { SEPARATEUR_PAGES } from './tranches'
import { QUALITE, qualiteCorrespondance, longueurCommune, termesRequete, phrasesRequete, occurrencesPhrase } from './normalisation.js'

let worker = null
let prochainId = 0
const enCours = new Map()   // id → { requete, resoudre, rejeter }

function demarrerWorker() {
  worker = new Worker(new URL('./pagefind.worker.js', import.meta.url), { type: 'module' })
  worker.onmessage = ({ data }) => {
    const attente = enCours.get(data.id)
    if (!attente) return
    if (data.progression) { attente.progression?.(data.progression); return }
    enCours.delete(data.id)
    if (data.erreur) attente.rejeter(new Error(data.erreur))
    else attente.resoudre({ total: data.total, filters: data.filters, donnees: data.donnees, pages: data.pages })
  }
  worker.onerror = e => {
    for (const attente of enCours.values()) attente.rejeter(new Error(e.message || 'worker Pagefind'))
    enCours.clear()
    worker.terminate()
    worker = null
  }
}

function abandonnerSauf(requete) {
  const depassees = [...enCours.values()].filter(a => a.requete !== requete)
  if (depassees.length === 0) return
  worker.terminate()
  worker = null
  for (const [id, attente] of enCours) {
    if (attente.requete === requete) continue
    enCours.delete(id)
    attente.rejeter(new DOMException('recherche remplacée', 'AbortError'))
  }
  // Les recherches de la requête courante étaient dans le worker terminé : on les relance.
  const relancer = [...enCours.entries()]
  enCours.clear()
  for (const [, attente] of relancer) attente.relancer()
}

/**
 * Recherche Pagefind, sans ses correspondances de repli (vérifiées dans le worker).
 * Retourne { total, filters, donnees, pages } : nombre de tranches trouvées,
 * comptes par filtre, les `nbDonnees` premiers fragments (content, locations,
 * meta…) et, si `pages`, le nombre de pages trouvées par livre (null si inconnu).
 *   options     : options de recherche Pagefind (filters…) ;
 *   cle         : les recherches de même clé ne s'interrompent pas entre elles (par
 *                 défaut la requête ; la variante exacte d'une requête prend la clé de celle-ci) ;
 *   progression : ({ faits, total }) => …, appelée une fois le calcul terminé puis
 *                 à chaque fragment téléchargé (seulement si nbDonnees > 0).
 */
export function rechercher(requete, { options = {}, nbDonnees = 0, cle = requete, progression = null, pages = false } = {}) {
  return new Promise((resoudre, rejeter) => {
    const attente = { requete: cle, resoudre, rejeter, progression }
    attente.relancer = () => {
      if (!worker) demarrerWorker()
      const id = prochainId++
      enCours.set(id, attente)
      worker.postMessage({ id, base: url('').replace(/\/+$/, ''), requete, options, nbDonnees, pages })
    }
    if (worker) abandonnerSauf(cle)
    attente.relancer()
  })
}

// Poids d'un mot marqué selon la qualité de la correspondance, pour placer la fenêtre de l'extrait
const POIDS = { [QUALITE.EXACT]: 4, [QUALITE.PREFIXE]: 2, [QUALITE.PROCHE]: 1 }

/**
 * Extraits affichables d'un résultat Pagefind (une tranche de pages) : un par page
 * qui contient la requête, dans l'ordre des pages. Chacun est la fenêtre de
 * `taille` mots qui contient les meilleures occurrences, où seule la partie
 * trouvée de chaque mot est marquée (« honneur » dans « d'honneur, », « loup »
 * dans « loups »).
 *
 * Pagefind renvoie les positions dans `content` (texte normalisé de toute la
 * tranche). On les ramène page par page aux mots du texte original (meta.texte)
 * en refaisant le découpage de l'indexation : chaque mot original donne zéro
 * (mot vide), un ou plusieurs mots indexés.
 * `normaliseur` : résultat de creerNormaliseur(), le même qu'à l'indexation.
 *
 * Les positions dont le mot ne correspond à aucun terme (qualiteCorrespondance)
 * sont ignorées. Pour une phrase entre guillemets, Pagefind ne renvoie que la
 * première occurrence de la tranche : toutes sont cherchées dans `content`. Pagefind exige tous les termes de la requête dans un même
 * enregistrement, donc dans la même tranche : seules sont gardées les pages qui
 * contiennent chacun des termes de `requete` (requête normalisée), ou l'un d'eux
 * si `tousLesTermes` est faux.
 *
 * Retourne [{ page, n, occurrences, segments, coupeAvant, coupeApres,
 *             phrase, qualiteMin, qualiteSomme }] : phrase vaut 1 si les termes
 * se suivent quelque part dans la page, mots exacts (voir comparerPertinence).
 */
export function extraitsParPage(donnees, requete, normaliseur, taille = 32, tousLesTermes = true) {
  const { motsIndexes, motsIndexesAvecPlages } = normaliseur
  const textes = donnees.meta.texte.split(SEPARATEUR_PAGES)
  const numeros = donnees.meta.n.split(SEPARATEUR_PAGES)
  const debutTranche = Number(donnees.meta.debut)
  const termes = termesRequete(requete)

  // Position dans `content` → [page dans la tranche, mot dans la page, mot indexé dans ce mot]
  const pagesMots = textes.map(t => t.split(' '))
  const contenu = donnees.content.split(' ')
  const versMot = []
  pagesMots.forEach((mots, p) => mots.forEach((mot, i) => {
    motsIndexes(mot).forEach((_, k) => versMot.push([p, i, k]))
  }))
  if (versMot.length !== donnees.word_count) {
    console.warn(`[recherche] découpage différent de l'index (${versMot.length} ≠ ${donnees.word_count})`, donnees.url)
  }

  // Meilleur terme pour le mot indexé d'une position : { t (indice du terme), qualite, longueur }
  const correspondance = pos => {
    const mot = contenu[pos] ?? ''
    let meilleur = null
    termes.forEach((terme, t) => {
      const qualite = qualiteCorrespondance(terme, mot)
      if (qualite && (!meilleur || qualite > meilleur.qualite)) meilleur = { t, qualite, longueur: longueurCommune(terme, mot) }
    })
    return meilleur
  }

  // Positions à marquer : celles de Pagefind, plus toutes les occurrences des phrases exactes
  let positions = donnees.locations
  const phrases = phrasesRequete(requete)
  if (phrases.length) {
    const toutes = new Set(positions)
    for (const phrase of phrases) {
      for (const debut of occurrencesPhrase(contenu, phrase)) phrase.forEach((_, j) => toutes.add(debut + j))
    }
    positions = [...toutes].sort((a, b) => a - b)
  }

  const parPage = new Map()   // page → { marques: Map(mot → [{ k, longueur, qualite }]), qualites: [par terme], phrase }
  for (const pos of positions) {
    const cible = versMot[pos]
    const c = cible && correspondance(pos)
    if (!c) continue
    const [p, i, k] = cible
    if (!parPage.has(p)) parPage.set(p, { marques: new Map(), qualites: termes.map(() => 0), phrase: 0 })
    const page = parPage.get(p)
    if (!page.marques.has(i)) page.marques.set(i, [])
    page.marques.get(i).push({ k, longueur: c.longueur, qualite: c.qualite })
    page.qualites[c.t] = Math.max(page.qualites[c.t], c.qualite)
    // Phrase exacte : les termes suivants occupent les positions suivantes, dans la même page
    if (termes.length > 1 && c.t === 0 && c.qualite === QUALITE.EXACT
      && termes.every((terme, j) => contenu[pos + j] === terme && versMot[pos + j]?.[0] === p)) page.phrase = 1
  }

  const pagesRetenues = [...parPage.keys()]
    .filter(p => (tousLesTermes ? parPage.get(p).qualites.every(q => q > 0) : true))
    .sort((a, b) => a - b)

  return pagesRetenues.map(p => {
    const mots = pagesMots[p]
    const { marques, qualites, phrase } = parPage.get(p)
    const indices = [...marques.keys()].sort((a, b) => a - b)
    const poids = i => Math.max(...marques.get(i).map(m => POIDS[m.qualite]))

    // Début de fenêtre : celui qui couvre le plus de poids (mots exacts d'abord)
    let debut = 0
    let meilleur = -1
    for (const m of indices) {
      const d = Math.max(0, m - Math.floor(taille / 4))
      const n = indices.filter(x => x >= d && x < d + taille).reduce((s, x) => s + poids(x), 0)
      if (n > meilleur) { meilleur = n; debut = d }
    }
    const fin = Math.min(mots.length, debut + taille)

    const segments = []
    const ajouter = (texte, marque) => {
      if (!texte) return
      const dernier = segments.at(-1)
      if (dernier && dernier.marque === marque) dernier.texte += texte
      else segments.push({ texte, marque })
    }
    for (let i = debut; i < fin; i++) {
      if (i > debut) ajouter(' ', false)   // les espaces restent hors des <mark>
      const mot = mots[i]
      if (!marques.has(i)) { ajouter(mot, false); continue }
      // Plages marquées dans le mot original, fusionnées
      const decoupage = motsIndexesAvecPlages(mot)
      const plages = marques.get(i)
        .map(m => decoupage[m.k]?.plage(0, m.longueur))
        .filter(Boolean)
        .sort((a, b) => a[0] - b[0])
      let curseur = 0
      for (const [a, b] of plages) {
        if (b <= curseur) continue
        ajouter(mot.slice(curseur, Math.max(a, curseur)), false)
        ajouter(mot.slice(Math.max(a, curseur), b), true)
        curseur = b
      }
      ajouter(mot.slice(curseur), false)
    }

    const presents = qualites.filter(q => q > 0)
    return {
      page: debutTranche + p,
      n: numeros[p],
      occurrences: indices.length,
      segments,
      coupeAvant: debut > 0,
      coupeApres: fin < mots.length,
      phrase,
      qualiteMin: presents.length === qualites.length ? Math.min(...qualites) : 0,
      qualiteSomme: presents.reduce((s, q) => s + q, 0),
    }
  })
}
