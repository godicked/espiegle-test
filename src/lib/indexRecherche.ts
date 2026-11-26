/**
 * indexRecherche.ts — construit l'index plein texte Pagefind (build et dev).
 * Appelé par l'intégration `rechercheIndex()` d'astro.config.mjs.
 *
 * Un enregistrement Pagefind par tranche de pages (PAGES_PAR_TRANCHE, les mêmes
 * tranches que l'affichage de la page livre) : un enregistrement par page donnait
 * ~156 000 fichiers pour 600 livres, une indexation plus que linéaire et des
 * recherches lentes sur les mots fréquents (temps proportionnel au nombre de résultats).
 *   content : mots normalisés des pages de la tranche, à la suite (normalisation.js +
 *             data/equivalences.tsv, sans les mots vides), seul texte indexé ;
 *   meta    : livre (id nakala), debut (index de la première page = canvas IIIF),
 *             n (@n du XML de chaque page) et texte (texte original de chaque page,
 *             affiché dans les extraits), pages séparées par SEPARATEUR_PAGES ;
 *   filters : livre, pour restreindre une recherche aux livres retenus par les facettes.
 *
 * Chaque mot du texte original (découpé sur les espaces) donne zéro, un ou plusieurs
 * mots de `content`, dans l'ordre : le navigateur refait ce découpage pour situer
 * page par page les positions renvoyées par Pagefind (extraitsParPage, pagefind.js).
 *
 * TRANCHES_PAGES (écrit à côté de l'index) : nombre de mots indexés de chaque page,
 * par tranche, sous l'identifiant de résultat Pagefind (nom du fichier fragment,
 * sans le préfixe de langue). Les résultats d'une recherche donnent les positions
 * des mots trouvés sans télécharger les fragments : avec cette table, le worker
 * compte les pages trouvées de chaque livre (pagefind.worker.js).
 *   { livres: [id…], tranches: { <hash>: [indice du livre, debut, longueur de chaque page…] } }
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import * as pagefind from 'pagefind'
import { getLivres, getTextePages, getEquivalences } from './parseData'
import { creerNormaliseur, LANGUE_INDEX } from './normalisation.js'
import { PAGES_PAR_TRANCHE, SEPARATEUR_PAGES, TRANCHES_PAGES } from './tranches'

export async function construireIndexRecherche(outputPath: string): Promise<{ livres: number, pages: number }> {
  const { motsIndexes } = creerNormaliseur(getEquivalences())
  const { index, errors } = await pagefind.createIndex()
  if (!index) throw new Error(`[recherche] Pagefind : ${errors.join(', ')}`)

  let livres = 0
  let pages = 0
  const idsLivres: string[] = []
  const longueursParUrl = new Map<string, number[]>()   // url de la tranche → [livre, debut, longueurs…]
  for (const livre of getLivres()) {
    const textePages = getTextePages(livre.id)
    if (textePages.length > 0) livres++
    for (let debut = 0; debut < textePages.length; debut += PAGES_PAR_TRANCHE) {
      const tranche = textePages.slice(debut, debut + PAGES_PAR_TRANCHE)
      const motsPages = tranche.map(p => p.texte.split(' ').flatMap(motsIndexes))
      const content = motsPages.flat().join(' ')
      if (!content) continue
      const urlTranche = `/livres/${livre.slug}/#page-${debut}`
      if (idsLivres.at(-1) !== livre.id) idsLivres.push(livre.id)
      longueursParUrl.set(urlTranche, [idsLivres.length - 1, debut, ...motsPages.map(m => m.length)])
      const resultat = await index.addCustomRecord({
        url: urlTranche,
        content,
        language: LANGUE_INDEX,
        meta: {
          livre: livre.id,
          debut: String(debut),
          n: tranche.map(p => String(p.n)).join(SEPARATEUR_PAGES),
          texte: tranche.map(p => p.texte).join(SEPARATEUR_PAGES),
        },
        filters: { livre: [livre.id] },
      })
      if (resultat.errors.length) console.warn(`[recherche] ${livre.id} pages ${debut}+ :`, resultat.errors)
      pages += tranche.length
    }
  }

  const ecriture = await index.writeFiles({ outputPath })
  if (ecriture.errors.length) throw new Error(`[recherche] Pagefind : ${ecriture.errors.join(', ')}`)
  await pagefind.close()

  // Identifiant Pagefind de chaque tranche : nom de son fragment, dont le contenu donne l'url
  const dossierFragments = path.join(outputPath, 'fragment')
  const tranches: Record<string, number[]> = {}
  for (const fichier of fs.readdirSync(dossierFragments)) {
    if (!fichier.endsWith('.pf_fragment')) continue
    const brut = zlib.gunzipSync(fs.readFileSync(path.join(dossierFragments, fichier)))
    const { url } = JSON.parse(brut.subarray('pagefind_dcd'.length).toString('utf8'))
    const longueurs = longueursParUrl.get(url)
    if (longueurs) tranches[fichier.replace(/\.pf_fragment$/, '').replace(/^[^_]*_/, '')] = longueurs
  }
  fs.writeFileSync(path.join(outputPath, TRANCHES_PAGES), JSON.stringify({ livres: idsLivres, tranches }))
  return { livres, pages }
}
