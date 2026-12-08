# Catalogues ClimERI-France

Ce dépôt contient les catalogues Intake-ESM et les sources de leur viewer React/Vite.
Les CSV compressés et leurs descripteurs JSON restent à la racine. Le code du viewer
est dans `viewer/`. La version compilée est générée automatiquement ; elle n'est plus
versionnée dans `viewer/assets/`.

## Travailler en local

Avec Node.js 22 et npm, depuis la racine du dépôt :

```bash
npm ci --prefix viewer
npm run dev
```

Ouvrir l'adresse locale affichée par Vite, avec le chemin `/viewer/`.
Les catalogues sont servis depuis la racine du dépôt, sans les recopier dans les sources.

Pour vérifier exactement le site statique à publier :

```bash
npm test
npm run build
npm run preview
```

Ouvrir `http://127.0.0.1:4173/viewer/`. Un lien direct peut sélectionner un catalogue :
`http://127.0.0.1:4173/viewer/?catalog=CMIP7-IPSL-noQC.csv.gz`.
Le site complet est dans `dist/` : catalogues à la racine, application dans `dist/viewer/`.
Le dossier `viewer/dist/` contient uniquement la construction de l'application.

## Publication GitHub Pages

Le workflow `.github/workflows/pages.yml` installe les dépendances, exécute les tests,
construit le site et publie le contenu de `dist/` lors d'un push sur `main`, ou d'un
lancement manuel du workflow. Aucun accès à THREDDS n'est nécessaire pour cette construction.

**Migration nécessaire dans GitHub : Settings → Pages → Build and deployment → Source :
GitHub Actions.** La publication depuis la racine d'une branche ne convient plus :
`viewer/index.html` est maintenant un fichier source Vite.

L'adresse du viewer reste :
`https://espri-mod.github.io/CLIMERI-catalogs/viewer/`.
Les liens existants avec `?catalog=...` et les filtres dans l'URL restent utilisables.

## Manifest et chemins scientifiques

`npm run manifest` lit les descripteurs Intake-ESM JSON de la racine et vérifie que
chaque CSV référencé est présent. La même génération est exécutée avant le développement
et la construction du viewer. Elle produit `viewer/public/catalogs.json`, ignoré par Git.
Les nouveaux catalogues apparaissent donc au prochain démarrage ou à la prochaine construction.
Une archive absente fait échouer la construction au lieu de publier un lien cassé.

Le manifest inclut tous les catalogues JSON présents, même ceux qui ne sont pas encore
répertoriés dans `master.yml`. Celui-ci reste le catalogue institutionnel d'origine.

Les adresses de transport et les chemins scientifiques ont des rôles distincts :

| Usage | Exemple |
| --- | --- |
| Téléchargement par le navigateur | `../CMIP7.csv.gz`, relatif au viewer |
| Ouverture du catalogue dans le code Python généré | `/modfs/catalogs/CMIP7.json` |
| Chemin d'un fichier NetCDF dans les CSV | `/bdd/...` ou `/thredds/tgcc/...` |

La génération du site copie les JSON, les CSV et `master.yml` sans changer leur contenu.
Le champ `catalog_file` des JSON et la colonne `path` des CSV conservent leurs valeurs
scientifiques. Ces chemins supposent que le notebook Python a accès aux systèmes de
fichiers institutionnels ; publier le viewer ne publie pas les fichiers NetCDF.

## THREDDS

Le scanner THREDDS et le proxy local sont conservés dans le même code source.
La configuration publiée sur GitHub Pages contient `scanThredds: false` : elle empêche
le scan, même si une URL THREDDS a été intégrée accidentellement à la construction.
Pour le déploiement THREDDS, voir `viewer/README.md`.

## Origine des sources

Les sources du viewer ont été importées de
`git@gitlab.in2p3.fr:ipsl/espri/espri-mod/intake-explorer.git`, révision
`f877ff9` (`Add prebuilt THREDDS catalog indexes for static Pages deploys`).
Le dépôt source indépendant est conservé ; son dossier `.git` n'est pas importé.
