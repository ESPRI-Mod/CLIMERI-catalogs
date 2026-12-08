# Viewer des catalogues Intake-ESM

Sources React, TypeScript, Vite et DuckDB-WASM du viewer ClimERI-France.
Les instructions de développement et de publication GitHub Pages se trouvent dans
le `README.md` à la racine du dépôt.

## Fonctionnement

Le viewer lit `catalogs.json` à côté de son `index.html`. Les entrées du manifest
généré contiennent le nom du CSV, son URL relative à l'application, sa taille et
`catalogJsonPath`, le chemin scientifique du descripteur utilisé dans le script Intake.
Les archives sont téléchargées à la demande ; un navigateur neuf affiche le choix
des catalogues sans télécharger automatiquement la première archive.

DuckDB-WASM construit un index agrégé et le met en cache via OPFS, avec repli IndexedDB.
Le code de génération Intake conserve `/modfs/catalogs/<nom>.json` comme valeur par défaut
si un fichier ouvert directement n'a pas d'entrée dans le manifest.

## Déploiement THREDDS avec le même viewer

Après `npm run build` depuis la racine du dépôt, copier le contenu de `dist/viewer/`
dans le répertoire du viewer servi par THREDDS ou par votre serveur HTTP.
Pour utiliser le scan dynamique à la place du manifest statique, ne pas déployer
`catalogs.json` et remplacer `config.json` dans cette copie publiée par :

```json
{
  "scanThredds": true,
  "threddsUrls": [
    "https://thredds-su.ipsl.fr/thredds/catalog/climeri_catalog/catalog.html"
  ]
}
```

Le scanner essaie le XML puis le HTML et conserve les URL HTTPServer THREDDS.
Le serveur doit permettre les requêtes du navigateur, par une origine commune,
une configuration CORS ou un proxy. Un proxy personnalisé peut être renseigné avec
`threddsProxyUrl` dans le même fichier. Ne pas modifier le `config.json` de GitHub Pages.

Pour développer contre THREDDS, renseigner l'URL dans `viewer/.env.local`
(`VITE_THREDDS_CATALOG_URL`) ou dans `viewer/public/config.json`, activer `scanThredds`
dans ce dernier, puis démarrer Vite. Le proxy de développement restreint aux origines
configurées est conservé. Rétablir `scanThredds: false` avant de versionner ce fichier.

## Pré-indexation facultative

Le script d'origine reste disponible, sans être activé par le workflow GitHub Pages :

```bash
cd viewer
npm run sync-thredds -- --local ..
# ou : npm run sync-thredds -- --url https://serveur/thredds/catalog/.../catalog.xml
```

Il génère `public/prebuilt/` et un manifest d'index agrégés. La génération normale du
manifest local remplace ce manifest avant le développement ou la construction ; pour
une publication spécifique d'index précalculés, lancer la pré-indexation puis
`npx tsc -b && npx vite build` depuis `viewer/`. Les index seuls ne remplacent pas les
CSV complets pour les opérations qui nécessitent les chemins de fichiers.

## Sources importées

Projet d'origine : `ipsl/espri/espri-mod/intake-explorer` sur GitLab IN2P3,
révision `f877ff9`. Le scanner, le moteur DuckDB, le cache et l'interface proviennent
de ce projet ; le packaging et le manifest local sont gérés par le dépôt parent.
