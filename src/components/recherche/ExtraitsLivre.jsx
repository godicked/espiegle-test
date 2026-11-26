import { useEffect, useState } from 'react'
import { rechercher, extraitsParPage } from '../../lib/pagefind'
import { comparerPertinence } from '../../lib/normalisation'
import { url } from '../../lib/url'
import ExtraitTranscription from './ExtraitTranscription.jsx'
import BarreChargement from './BarreChargement.jsx'

// Tranches de 20 pages chargées par carte (un fragment Pagefind chacune)
const TRANCHES_PAR_CARTE = 3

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
 */
export default function ExtraitsLivre({ livreId, slug, requete, normaliseur, nbTranches, onPages, max = 3 }) {
  const [extraits, setExtraits] = useState(null)
  const [progression, setProgression] = useState(null)   // fragments téléchargés, une fois le calcul fait

  useEffect(() => {
    let annule = false
    setExtraits(null)
    setProgression(null)
    rechercher(requete, {
      options: { filters: { livre: livreId } },
      nbDonnees: TRANCHES_PAR_CARTE,
      progression: p => { if (!annule) setProgression(p) },
    })
      .then(({ donnees }) => {
        if (annule) return
        // Toutes les pages qui ont au moins un terme ; complètes : qualiteMin > 0 (tous les termes)
        const toutes = donnees.flatMap(d => extraitsParPage(d, requete, normaliseur, 32, false))
        const completes = toutes.filter(e => e.qualiteMin > 0)
        const partiel = completes.length === 0
        const pages = partiel ? toutes : completes
        onPages?.({ nb: partiel ? 0 : pages.length, exact: donnees.length >= nbTranches, partiel })
        setExtraits(pages
          .toSorted((a, b) => comparerPertinence(a, b) || (b.occurrences - a.occurrences) || (a.page - b.page))
          .slice(0, max))
      })
      .catch(() => { if (!annule) setExtraits([]) })
    return () => { annule = true }
  }, [livreId, requete, normaliseur, nbTranches, onPages, max])

  if (extraits === null) {
    return <BarreChargement compacte progression={progression}
      libelle={progression ? 'Chargement des passages' : 'Recherche des passages…'} />
  }
  if (extraits.length === 0) return null

  return (
    <div className="extraits-container">
      {extraits.map(extrait => (
        <a key={extrait.page} className="extrait-lien" href={url(`/livres/${slug}/#page-${extrait.page}`)}>
          <ExtraitTranscription extrait={extrait} />
        </a>
      ))}
    </div>
  )
}
