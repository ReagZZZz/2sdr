# 2SDR — Les Saints Sauveurs du Rock

Site du festival 2SDR (samedi 30 octobre 2027, Espace Culturel, Saint-Sauveur-Lendelin), avec espace bénévole et administration.
Hébergé sur Cloudflare Workers, avec une base de données D1. Chaque push sur `main` redéploie le site.

## Pages

| Adresse | Rôle |
|---|---|
| `/` | Site public : programme, inscription bénévole, billetterie, merch, newsletter |
| `/connexion` | Connexion (bénévoles et organisateurs), mot de passe oublié |
| `/mot-de-passe` | Création ou changement de mot de passe (lien reçu par e-mail) |
| `/benevoles` | Espace bénévole : planning et repas, qui est là, textile staff, contacts du pôle |
| `/admin` | Administration : bénévoles, planning et repas, merch, groupes, newsletter, inventaire, paramètres |

## Fonctionnement

- Un bénévole s'inscrit sur le site. Un organisateur le valide dans l'admin : le bénévole reçoit un lien pour créer son mot de passe (si l'envoi d'e-mails n'est pas activé, l'admin affiche le lien à transmettre).
- Les groupes, la date, l'heure d'ouverture et le lien de billetterie saisis dans l'admin s'affichent sur le site.
- Une newsletter « programmée » part automatiquement le jour prévu, à 9 h. Chaque e-mail contient un lien de désinscription.
- Mots de passe chiffrés (PBKDF2), sessions en cookie sécurisé, limite d'essais de connexion.

## Configuration Cloudflare

Dans le Worker `2sdr` > Paramètres > Variables et secrets :

| Nom | Type | Rôle |
|---|---|---|
| `SETUP_CODE` | Secret | Code demandé pour créer le premier compte admin sur `/admin` |
| `RESEND_API_KEY` | Secret | Clé de [Resend](https://resend.com) pour envoyer les e-mails |

`SITE_URL`, `MAIL_FROM` et `MAIL_REPLY_TO` sont dans `wrangler.jsonc`. L'adresse d'envoi doit appartenir à un domaine vérifié dans Resend (par exemple `2sdr.fr`).

## Développement

```
npm install
echo "SETUP_CODE=code-local" > .dev.vars
npx wrangler dev
```

Code serveur : `src/worker.js` (API), `src/mails.js` (gabarits d'e-mails), `src/seed.js` (données de départ).

## Partage, domaine et Google

Pour l'accueil, le serveur remplit lui-même l'adresse du site (`og:url`, `og:image`, `canonical`) à partir de `SITE_URL` (`wrangler.jsonc`). Il y ajoute aussi la fiche « événement » lue par Google (schema.org `MusicEvent`). Cette fiche reprend la date, les horaires des Kids du rock, les vrais noms de groupes dès qu'ils remplacent les crochets, ainsi que le lien et le prix de la billetterie dès qu'ils sont saisis dans l'admin.

`/robots.txt` et `/sitemap.xml` sont générés à partir de `SITE_URL`. Les pages privées (admin, bénévoles, trésorerie, gestion des mécènes, connexion, mot de passe) portent `noindex`.

Le jour où 2sdr.fr est branché, mets à jour `SITE_URL` et les balises de partage de `public/mecenat.html`.

## Vidéos Rewind

Déposer les vidéos (MP4 vertical 9:16, 10 à 30 s) dans `public/videos/` avec les noms attendus dans `public/index.html` (`2sdr-2025.mp4`, etc.), puis passer `dispo:false` à `dispo:true` pour chacune.

## Boutique en ligne (HelloAsso)

La page `/boutique` vend les articles de « Merch & stock » qui ont un prix, hors t-shirts staff. Le paiement passe par HelloAsso Checkout, gratuit pour les associations. Les ventes payées sont déduites du stock du stand, et une commande non payée réserve le stock pendant 30 minutes. L'admin a un écran « Boutique en ligne » pour ouvrir ou fermer la boutique, régler les modes de retrait et les frais d'envoi, et suivre les commandes (préparée, remise, expédiée avec n° de suivi).

Mise en route :
1. Sur helloasso.com, depuis le compte de l'association : *Mon compte > Intégrations et API*. Il faut un compte vérifié pour recevoir des paiements. Récupère le **Client ID**, le **Client Secret** et le **slug** de l'association (la partie de l'adresse après `/associations/`).
2. Dans Cloudflare, Workers > 2sdr > Settings > Variables and Secrets, ajoute :
   - `HELLOASSO_CLIENT_ID` (secret)
   - `HELLOASSO_CLIENT_SECRET` (secret)
   - `HELLOASSO_SLUG` (texte)
   - pour un essai sans vrai paiement, `HELLOASSO_SANDBOX` = `1`, avec des accès créés sur helloasso-sandbox.com.
3. Dans HelloAsso, renseigne l'adresse de notification : `https://<site>/api/helloasso/notification`. Elle est facultative mais conseillée : le site revérifie de toute façon chaque paiement auprès de l'API HelloAsso.
4. Dans l'admin, écran « Boutique en ligne », règle les modes de retrait, puis active « Boutique ouverte ».
