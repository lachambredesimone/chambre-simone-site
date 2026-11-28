# Module de réservation – La Chambre de Simone

Ce module est ajouté sur une branche séparée et n'est pas destiné à être publié avant configuration et recette.

## Architecture
- Pages statiques : `reservations.html` et `admin-reservations.html`
- API Cloudflare Functions : `functions/api/`
- Base Cloudflare D1 : migration `migrations/0001_reservations.sql`

## Configuration Cloudflare à faire avant activation
1. Dans le projet **Cloudflare Pages** qui déploie ce dépôt, associer la base D1 avec le binding nommé `DB` pour les Pages Functions.
2. Exécuter la migration SQL `migrations/0001_reservations.sql` sur la base `simone-reservations`.
3. Ajouter les variables/secrets d’environnement aux Pages Functions : `ADMIN_PASSWORD` (mot de passe long et unique) et `SESSION_SECRET` (valeur aléatoire d'au moins 32 octets).
4. Pour les notifications, configurer `RESEND_API_KEY`, `NOTIFY_EMAIL` et un expéditeur vérifié `EMAIL_FROM`. Sans cela, les demandes sont enregistrées mais aucun e-mail n'est envoyé.
5. Le dépôt doit être déployé comme **Cloudflare Pages** (et non comme un Worker statique autonome) pour que le dossier `functions/` active les Pages Functions. Vérifier le déploiement de prévisualisation de la branche avant toute publication sur `main`.

## Pages
- `/reservations.html` : calendrier et demande publique.
- `/admin-reservations.html` : espace d'administration.

## Règles
- Une demande crée un blocage temporaire de 24 heures.
- L'acceptation transforme la demande en réservation confirmée.
- Le refus libère la date.
- Les dates bloquées manuellement sont indisponibles.
- Le système limite à 4 voyageurs ; adapter cette règle si nécessaire.

## À tester avant ouverture
- concurrence de deux demandes sur la même date ;
- expiration des demandes après 24 h ;
- acceptation/refus et blocage manuel ;
- session admin, expiration et déconnexion ;
- fuseau horaire local ;
- notifications e-mail et délivrabilité ;
- intégration visuelle avec le site et parcours mobile.

**Important :** ce module ne doit pas être annoncé comme opérationnel tant que le binding D1, les secrets, les e-mails et les tests ne sont pas terminés.
