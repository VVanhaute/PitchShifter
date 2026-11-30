# Pitch Studio

Application locale pour transposer un morceau (demi-ton par demi-ton). Rien à installer, aucune commande à lancer.

## Lancer

- Double-cliquez sur **Pitch Studio.lnk** : l'appli s'ouvre dans sa propre fenêtre (Edge en mode application).
- Ou ouvrez `index.html` dans **Chrome** ou **Edge**.

La bibliothèque est stockée dans le navigateur (IndexedDB). Chrome et Edge ont chacun leur propre bibliothèque.

## Fonctions

| Onglet | Rôle |
|---|---|
| **Transposer** | Importer un fichier (MP3, WAV, FLAC, OGG, M4A…), choisir de −12 à +12 demi-tons avec un réglage fin de ±50 cents, pré-écouter en temps réel, puis convertir en WAV. Le tempo est conservé, sauf en mode « vinyle ». |
| **Écoute & enregistrement** | Enregistrer un onglet (Spotify Web, YouTube…), tout le son du PC ou un périphérique (Mixage stéréo, VB-CABLE, micro), puis le re-pitcher. |
| **Live** | Transposer en direct une source (onglet ou périphérique) et la rejouer sur la sortie choisie. Latence ≈ 40–80 ms. La sortie transposée peut aussi être enregistrée. |

## Live avec l'application Spotify (desktop)

1. Installez [VB-CABLE](https://vb-audio.com/Cable/) (gratuit).
2. Dans Windows, allez dans *Paramètres › Son › Mélangeur de volume* et choisissez **CABLE Input** comme sortie de Spotify.
3. Dans Pitch Studio, onglet **Live** : source = **CABLE Output**, sortie = votre casque ou vos haut-parleurs.

Pour Spotify Web, choisissez simplement la source **Un onglet** : le son d'origine de l'onglet est coupé automatiquement.

## Technique

- `js/dsp.js` : FFT, transposition hors ligne (vocodeur de phase avec verrouillage de phase et rééchantillonnage sinc), transposition temps réel en flux, encodeur WAV.
- `js/audio-engine.js` : AudioWorklets (pitch temps réel, enregistreur PCM sans perte), Workers (un par canal), captures.
- `js/library.js` : stockage IndexedDB.
- `js/app.js` : interface.
