/**
 * MoteurFacettes.jsx — orchestrateur du moteur de recherche à facettes.
 *
 * Facettes et métadonnées (titre, sous-titre, auteur) : filtrées dans le
 * navigateur. Le catalogue est chargé au montage depuis /recherche-donnees.json
 * (voir src/pages/recherche-donnees.json.ts), les définitions de facettes arrivent en props.
 * Plein texte : index Pagefind chargé à la demande (src/lib/pagefind.js),
 * restreint aux livres retenus par les facettes. Requête et texte passent par
 * la même normalisation (src/lib/normalisation.js + data/equivalences.tsv).
 */
import { useState, useMemo, useEffect } from 'react'
import { creerNormaliseur, requeteExacte, termesRequete } from '../lib/normalisation'
import { url } from '../lib/url'
import { rechercher } from '../lib/pagefind'
import { telechargerResultats } from '../lib/exportCsv'
import { FacetteSelect, FacetteRange, FacetteTexte } from './recherche/Facettes.jsx'
import CarteResultat from './recherche/CarteResultat.jsx'
import BarreChargement from './recherche/BarreChargement.jsx'
import { messageMotsIgnores } from './recherche/motsIgnores'
import '../styles/moteur-facettes.css'

// Cartes affichées par tranche : chacune charge ses passages à l'affichage.
const PAR_TRANCHE = 20

/** Catalogue en colonnes ({ colonnes, lignes }) → un objet par livre. */
const versLivres = ({ colonnes, lignes }) =>
  lignes.map(ligne => Object.fromEntries(colonnes.map((c, i) => [c, ligne[i]])))

export default function MoteurFacettes({ colonnesMeta, equivalences }) {
  const [livres, setLivres] = useState(null)   // null tant que le catalogue n'est pas chargé
  const [erreurCatalogue, setErreurCatalogue] = useState(false)
  const [recherche, setRecherche] = useState('')   // saisie en cours
  // Saisie validée (Entrée ou bouton « Rechercher ») : la recherche ne part pas à la frappe
  const [soumise, setSoumise] = useState('')
  const [filtres, setFiltres] = useState({})
  // comptes : tranches trouvées par livre ; exacts : mêmes comptes pour les variantes
  // exactes de la requête (voir l'effet de recherche plein texte)
  // pages : pages trouvées par livre (comptées par le worker), null si inconnu
  const [pleinTexte, setPleinTexte] = useState({ requete: '', comptes: {}, pages: null, exacts: null, erreur: false })
  const [nbAffiches, setNbAffiches] = useState(PAR_TRANCHE)
  // Étape en cours de la recherche plein texte, pour la barre d'attente :
  // { requete, tri: null | { faits, total } } (tri : recherches exactes terminées)
  const [etape, setEtape] = useState(null)

  const normaliseur = useMemo(() => creerNormaliseur(equivalences), [equivalences])
  const { motsNormalises, normaliserRequete, motsIgnores } = normaliseur

  useEffect(() => {
    fetch(url('/recherche-donnees.json'))
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() })
      .then(donnees => setLivres(versLivres(donnees)))
      .catch(e => { console.error('[recherche] catalogue', e); setErreurCatalogue(true) })
  }, [])

  const majFiltres = (key, valeur) => setFiltres(prev => ({ ...prev, [key]: valeur }))
  const reinitialiser = () => { setRecherche(''); setSoumise(''); setFiltres({}) }
  const lancerRecherche = e => { e.preventDefault(); setSoumise(recherche.trim()) }

  const requete = useMemo(() => normaliserRequete(soumise), [soumise, normaliserRequete])
  const saisieModifiee = recherche.trim() !== soumise

  useEffect(() => setNbAffiches(PAR_TRANCHE), [requete, filtres])

  // Mots normalisés des métadonnées, pour la recherche dans titre, sous-titre et auteur
  const motsMeta = useMemo(() => new Map((livres ?? []).map(l => [l.id, motsNormalises(
    [l.titre, l.sous_titre, Array.isArray(l.auteur) ? l.auteur.join(' ') : l.auteur].filter(Boolean).join(' ')
  )])), [livres, motsNormalises])

  const livresFiltres = useMemo(() => (livres ?? []).filter(livre =>
    colonnesMeta.every(meta => {
      const filtre = filtres[meta.key]
      if (!filtre || (Array.isArray(filtre) && filtre.length === 0)) return true
      const valeur = String(livre[meta.key] ?? '')
      if (meta.type === 'select') return filtre.includes(valeur)
      if (meta.type === 'range') return Number(valeur) >= filtre[0] && Number(valeur) <= filtre[1]
      if (meta.type === 'text') return valeur.toLowerCase().includes(String(filtre).toLowerCase())
      return true
    })
  ), [livres, colonnesMeta, filtres])

  // Nombre de tranches de pages trouvées par livre (un enregistrement Pagefind par
  // tranche, voir indexRecherche.ts), parmi les livres retenus par les facettes.
  // Pagefind élargit chaque terme à tous les mots qui le prolongent, et ses comptes
  // par livre ne distinguent pas exact et approché : pour trier les livres par
  // exactitude, on compte aussi les tranches de la phrase exacte (plusieurs termes)
  // et de chaque terme exact (un terme entre guillemets ne trouve que ce mot).
  // Ces recherches réutilisent les morceaux d'index déjà chargés (pas de réseau)
  // et ne portent que sur les livres trouvés par la première.
  useEffect(() => {
    if (!requete || livresFiltres.length === 0) return
    let annule = false
    const termes = termesRequete(requete)
    const comptes = r => r.filters.livre ?? {}
    setEtape({ requete, tri: null })
    const compterExacts = async trouves => {
      const ids = Object.keys(trouves).filter(id => trouves[id] > 0)
      if (ids.length === 0) return { phrase: null, parTerme: [] }
      const options = { filters: { livre: { any: ids } } }
      const requetes = [...(termes.length > 1 ? [requete] : []), ...termes]
      let faits = 0
      if (!annule) setEtape({ requete, tri: { faits, total: requetes.length } })
      const exacte = q => rechercher(requeteExacte(q), { options, cle: requete }).then(r => {
        if (!annule) setEtape({ requete, tri: { faits: ++faits, total: requetes.length } })
        return comptes(r)
      })
      const resultats = await Promise.all(requetes.map(exacte))
      return termes.length > 1
        ? { phrase: resultats[0], parTerme: resultats.slice(1) }
        : { phrase: null, parTerme: resultats }
    }
    rechercher(requete, { options: { filters: { livre: { any: livresFiltres.map(l => l.id) } } }, pages: true })
      .then(async large => {
        const trouves = comptes(large)
        const exacts = await compterExacts(trouves)
        if (!annule) setPleinTexte({ requete, comptes: trouves, pages: large.pages ?? null, exacts, erreur: false })
      })
      .catch(e => {
        if (annule || e.name === 'AbortError') return
        console.error('[recherche]', e)
        setPleinTexte({ requete, comptes: {}, pages: null, exacts: null, erreur: true })
      })
    return () => { annule = true }
  }, [requete, livresFiltres])

  const enCours = requete !== '' && livresFiltres.length > 0 && pleinTexte.requete !== requete

  /**
   * Tri par pertinence :
   *   1. termes dans le titre, le sous-titre ou l'auteur : mots exacts, puis début de mot ;
   *   2. tranches où la phrase exacte apparaît (requête de plusieurs termes) ;
   *   3. nombre de termes trouvés exactement dans la transcription ;
   *   4. tranches contenant les termes exacts ;
   *   5. pages trouvées (mots prolongés ou approchés compris), puis tranches.
   */
  const resultats = useMemo(() => {
    if (!requete) return livresFiltres.map(l => ({ ...l, _nbTranches: 0 }))
    const termes = termesRequete(requete)
    const aJour = pleinTexte.requete === requete
    const comptes = aJour ? pleinTexte.comptes : {}
    const exacts = aJour ? pleinTexte.exacts : null
    const pages = aJour ? pleinTexte.pages : null
    return livresFiltres
      .map(l => {
        const mots = motsMeta.get(l.id)
        const meta = termes.every(t => mots.includes(t)) ? 2 : termes.every(t => mots.some(m => m.startsWith(t))) ? 1 : 0
        const parTerme = exacts?.parTerme.map(c => c[l.id] ?? 0) ?? []
        const nbTranches = comptes[l.id] ?? 0
        return {
          ...l,
          _dansMeta: meta > 0,
          _meta: meta,
          _nbTranches: nbTranches,
          _nbPages: pages && nbTranches > 0 ? (pages[l.id] ?? 0) : null,
          _nbPhrase: exacts?.phrase?.[l.id] ?? 0,
          _nbTermesExacts: parTerme.filter(n => n > 0).length,
          // Estimation : chaque terme exact est compté à part, pas forcément dans les mêmes tranches
          _nbTranchesExactes: parTerme.length ? Math.min(nbTranches, ...parTerme) : 0,
        }
      })
      .filter(l => l._dansMeta || l._nbTranches > 0)
      .sort((a, b) => (b._meta - a._meta)
        || (b._nbPhrase - a._nbPhrase)
        || (b._nbTermesExacts - a._nbTermesExacts)
        || (b._nbTranchesExactes - a._nbTranchesExactes)
        || ((b._nbPages ?? 0) - (a._nbPages ?? 0))
        || (b._nbTranches - a._nbTranches))
  }, [requete, livresFiltres, motsMeta, pleinTexte])

  const ignores = useMemo(() => motsIgnores(soumise), [soumise, motsIgnores])

  const nbFiltresActifs = Object.values(filtres).filter(v =>
    v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)
  ).length

  return (
    <div className="moteur">
      <form className="recherche-barre" role="search" onSubmit={lancerRecherche}>
        <span className="material-icons recherche-icone">search</span>
        <input
          className="recherche-input"
          type="search"
          enterKeyHint="search"
          aria-label="Rechercher dans le titre ou la transcription"
          placeholder="Rechercher dans le titre ou la transcription (phrase exacte entre guillemets)"
          value={recherche}
          onChange={e => setRecherche(e.target.value)}
          autoFocus
        />
        {(recherche || soumise || nbFiltresActifs > 0) && (
          <button type="button" className="recherche-reset" onClick={reinitialiser} title="Réinitialiser">
            <span className="material-icons">close</span>
          </button>
        )}
        <button type="submit" className={`recherche-lancer${saisieModifiee ? ' recherche-lancer--modifiee' : ''}`}>
          Rechercher
        </button>
      </form>
      {saisieModifiee && soumise && (
        <p className="recherche-indice">Résultats pour « {soumise} » : appuyez sur Entrée pour lancer la nouvelle recherche.</p>
      )}

      <div className="moteur-corps">
        <aside className="facettes-panneau carte">
          <div className="facettes-entete">
            <h2 className="facettes-titre">Filtres</h2>
            {nbFiltresActifs > 0 && (
              <button className="facettes-reset" onClick={() => setFiltres({})}>
                Réinitialiser ({nbFiltresActifs})
              </button>
            )}
          </div>
          {colonnesMeta.filter(meta => meta.filtrable).map(meta => {
            if (meta.type === 'select') return <FacetteSelect key={meta.key} meta={meta} valeurActive={filtres[meta.key]} onChange={v => majFiltres(meta.key, v)} />
            if (meta.type === 'range') return <FacetteRange key={meta.key} meta={meta} valeurActive={filtres[meta.key]} onChange={v => majFiltres(meta.key, v)} />
            return <FacetteTexte key={meta.key} meta={meta} valeurActive={filtres[meta.key]} onChange={v => majFiltres(meta.key, v)} />
          })}
        </aside>

        <section className="resultats">
          <div className="resultats-entete">
            <p className="resultats-compteur">
              <strong>{resultats.length}</strong> résultat{resultats.length !== 1 ? 's' : ''}
              {livres && livres.length !== resultats.length && ` sur ${livres.length}`}
              {pleinTexte.erreur && pleinTexte.requete === requete && ' · recherche dans les transcriptions indisponible'}
            </p>
            {resultats.length > 0 && (
              <button
                className="btn-telecharger"
                onClick={() => telechargerResultats(resultats, colonnesMeta)}
                title="Télécharger les résultats (CSV)"
              >
                <span className="material-icons">download</span>
                Télécharger
              </button>
            )}
          </div>
          {ignores.length > 0 && <p className="resultats-ignores">{messageMotsIgnores(ignores)}</p>}
          {/* Le calcul de Pagefind ne donne pas d'avancement : barre indéterminée,
              avec le nombre de recherches exactes terminées pendant le tri */}
          {enCours && (
            <BarreChargement libelle={etape?.requete === requete && etape.tri
              ? `Tri par exactitude (${etape.tri.faits}/${etape.tri.total} recherche${etape.tri.total > 1 ? 's' : ''} exacte${etape.tri.total > 1 ? 's' : ''})…`
              : 'Recherche dans les transcriptions…'} />
          )}
          {livres === null ? (
            erreurCatalogue ? (
              <div className="resultats-vide carte">
                <span className="material-icons">error_outline</span>
                <p>Catalogue indisponible.</p>
              </div>
            ) : <BarreChargement libelle="Chargement du catalogue…" />
          ) : resultats.length === 0 && !enCours ? (
            <div className="resultats-vide carte">
              <span className="material-icons">search_off</span>
              <p>Aucun résultat pour ces critères.</p>
              <button className="btn btn-outlined" onClick={reinitialiser}>Réinitialiser la recherche</button>
            </div>
          ) : (
            <div className="resultats-liste">
              {resultats.slice(0, nbAffiches).map(livre => (
                <CarteResultat
                  key={livre.id}
                  livre={livre}
                  colonnesMeta={colonnesMeta}
                  filtresActifs={filtres}
                  requete={requete}
                  normaliseur={normaliseur}
                />
              ))}
              {resultats.length > nbAffiches && (
                <button className="btn btn-outlined resultats-plus" onClick={() => setNbAffiches(n => n + PAR_TRANCHE)}>
                  Afficher plus ({resultats.length - nbAffiches} restants)
                </button>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
