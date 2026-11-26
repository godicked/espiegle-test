import { useEffect, useRef, useState } from 'react'
import { rechercher, extraitsParPage } from '../../lib/pagefind'
import { comparerPertinence } from '../../lib/normalisation'
import { url } from '../../lib/url'
import ExtraitTranscription from './ExtraitTranscription.jsx'
import BarreChargement from './BarreChargement.jsx'

// Tranches de 20 pages chargées par carte (un fragment Pagefind chacune)
const TRANCHES_PAR_CARTE = 3
// Pages affichées par lot une fois toutes les pages chargées
const PAGES_PAR_LOT = 30

const parPertinence = (a, b) => comparerPertinence(a, b) || (b.occurrences - a.occurrences) || (a.page - b.page)

/**
 * Meilleurs passages d'un livre pour la requête, chargés à l'affichage de la
 * carte : seuls les fragments des tranches les plus pertinentes sont téléchargés.
 * Le classement de Pagefind favorise les mots exacts (CLASSEMENT dans
 * pagefind.worker.js) ; les passages sont ensuite triés par pertinence
 * (comparerPertinence), à pertinence égale par nombre d'occurrences.
 * Chaque passage ouvre la page correspondante du livre (#page-<index>).
 * onPages({ nb, exact }) : pages trouvées dans les tranches chargées ; exact si
 * toutes les tranches trouvées du livre (nbTranches) l'ont été ; partiel si aucune
 * page ne réunit tous les termes : on montre alors des pages qui en contiennent
 * une partie, plutôt qu'une carte vide. Sert de repli quand le nombre exact de
 * pages (livre._nbPages, compté par le worker) est inconnu.
 *
 * nbPages : nombre exact de pages trouvées (livre._nbPages), null si inconnu.
 * S'il dépasse les passages affichés, « Afficher les N pages » charge toutes les
 * tranches trouvées du livre (nbTranches fragments, avancement réel) et affiche
 * toutes ses pages, par lots de PAGES_PAR_LOT.
 */
export default function ExtraitsLivre({ livreId, slug, requete, normaliseur, nbTranches, nbPages = null, onPages, max = 3 }) {
  const [extraits, setExtraits] = useState(null)
  const [progression, setProgression] = useState(null)   // fragments téléchargés, une fois le calcul fait
  // Toutes les pages : null (non demandé), { chargement, progression } puis { pages }
  const [toutes, setToutes] = useState(null)
  const [nbVisibles, setNbVisibles] = useState(PAGES_PAR_LOT)
  const requeteCourante = useRef(requete)   // pour ignorer un chargement complet dépassé
  requeteCourante.current = requete

  // Pages qui ont tous les termes ; à défaut celles qui en ont une partie (partiel)
  const pagesTrouvees = donnees => {
    const avecUnTerme = donnees.flatMap(d => extraitsParPage(d, requete, normaliseur, 32, false))
    const completes = avecUnTerme.filter(e => e.qualiteMin > 0)
    const partiel = completes.length === 0
    return { pages: (partiel ? avecUnTerme : completes).toSorted(parPertinence), partiel }
  }

  useEffect(() => {
    let annule = false
    setExtraits(null)
    setProgression(null)
    setToutes(null)
    rechercher(requete, {
      options: { filters: { livre: livreId } },
      nbDonnees: TRANCHES_PAR_CARTE,
      progression: p => { if (!annule) setProgression(p) },
    })
      .then(({ donnees }) => {
        if (annule) return
        const { pages, partiel } = pagesTrouvees(donnees)
        onPages?.({ nb: partiel ? 0 : pages.length, exact: donnees.length >= nbTranches, partiel })
        setExtraits(pages.slice(0, max))
      })
      .catch(() => { if (!annule) setExtraits([]) })
    return () => { annule = true }
    // pagesTrouvees ne dépend que de requete et normaliseur, déjà listés
  }, [livreId, requete, normaliseur, nbTranches, onPages, max])

  const afficherTout = () => {
    setToutes({ chargement: true, progression: null })
    setNbVisibles(PAGES_PAR_LOT)
    const requeteDemandee = requete
    rechercher(requete, {
      options: { filters: { livre: livreId } },
      nbDonnees: nbTranches,
      progression: p => { if (requeteCourante.current === requeteDemandee) setToutes(t => t?.chargement ? { ...t, progression: p } : t) },
    })
      .then(({ donnees }) => {
        if (requeteCourante.current === requeteDemandee) setToutes({ pages: pagesTrouvees(donnees).pages })
      })
      .catch(() => { if (requeteCourante.current === requeteDemandee) setToutes(null) })
  }

  if (extraits === null) {
    return <BarreChargement compacte progression={progression}
      libelle={progression ? 'Chargement des passages' : 'Recherche des passages…'} />
  }
  if (extraits.length === 0) return null

  const affiches = toutes?.pages ? toutes.pages.slice(0, nbVisibles) : extraits
  // Bouton si des pages trouvées ne sont pas affichées (nombre exact, ou à défaut tranches non chargées)
  const resteAVoir = nbPages != null ? nbPages > extraits.length : nbTranches > TRANCHES_PAR_CARTE

  return (
    <div className="extraits-container">
      {affiches.map(extrait => (
        <a key={extrait.page} className="extrait-lien" href={url(`/livres/${slug}/#page-${extrait.page}`)}>
          <ExtraitTranscription extrait={extrait} />
        </a>
      ))}
      {toutes?.chargement && (
        <BarreChargement compacte progression={toutes.progression}
          libelle={toutes.progression ? 'Chargement de toutes les pages' : 'Recherche de toutes les pages…'} />
      )}
      <div className="extraits-actions">
        {resteAVoir && !toutes && (
          <button type="button" className="extraits-bouton" onClick={afficherTout}>
            <span className="material-icons">expand_more</span>
            {nbPages != null ? `Afficher les ${nbPages} pages` : 'Afficher toutes les pages'}
          </button>
        )}
        {toutes?.pages && toutes.pages.length > nbVisibles && (
          <button type="button" className="extraits-bouton" onClick={() => setNbVisibles(n => n + PAGES_PAR_LOT)}>
            <span className="material-icons">expand_more</span>
            Afficher plus ({toutes.pages.length - nbVisibles} restantes)
          </button>
        )}
        {toutes?.pages && (
          <button type="button" className="extraits-bouton" onClick={() => setToutes(null)}>
            <span className="material-icons">expand_less</span>
            Réduire
          </button>
        )}
      </div>
    </div>
  )
}
