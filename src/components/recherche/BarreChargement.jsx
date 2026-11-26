import '../../styles/barre-chargement.css'

/**
 * Barre d'attente de la recherche.
 * progression : { faits, total } quand l'avancement est mesuré (fragments
 * téléchargés), null sinon : barre indéterminée, aucune estimation inventée
 * (le calcul de Pagefind ne donne pas d'avancement).
 * libelle : ce qui est en cours, affiché au-dessus de la barre.
 */
export default function BarreChargement({ libelle, progression = null, compacte = false }) {
  const mesure = progression && progression.total > 0
  const ratio = mesure ? Math.min(1, progression.faits / progression.total) : 0
  return (
    <div className={`barre-chargement${compacte ? ' barre-chargement--compacte' : ''}`} role="status" aria-live="polite">
      {libelle && (
        <p className="barre-chargement-libelle">
          {libelle}
          {mesure && <span className="barre-chargement-compte"> {progression.faits}/{progression.total}</span>}
        </p>
      )}
      <div
        className={`barre-chargement-piste${mesure ? '' : ' barre-chargement-piste--indeterminee'}`}
        role="progressbar"
        aria-label={libelle}
        {...(mesure ? { 'aria-valuemin': 0, 'aria-valuemax': progression.total, 'aria-valuenow': progression.faits } : {})}
      >
        <div className="barre-chargement-remplissage" style={mesure ? { width: `${ratio * 100}%` } : undefined} />
      </div>
    </div>
  )
}
