# Module de réservation – La Chambre de Simone

Ce module est préparé sur la branche `feature/reservation-system`. Il n'est pas encore activé en production.

## Architecture retenue
- Hébergement : Cloudflare Worker existant `chambre-simone-site`.
- Site statique servi par les assets Cloudflare via `ASSETS`.
- API de réservation dans `_worker.js`.
- Base Cloudflare D1 : migration `migrations/0001_reservations.sql`.
- Pages publiques : `/reservations.html` et `/admin-reservations.html`.

## Configuration à effectuer après validation du déploiement de test
1. Vérifier que le Worker utilise la configuration `wrangler.jsonc` de cette branche.
2. Dans les paramètres du Worker, ajouter un binding D1 nommé exactement `DB`, relié à la base `simone-reservations`.
3. Exécuter le fichier SQL `migrations/0001_reservations.sql` sur cette base.
4. Ajouter les secrets Worker `ADMIN_PASSWORD` (mot de passe long et unique) et `SESSION_SECRET` (valeur aléatoire d'au moins 32 octets).
5. Pour les notifications e-mail, configurer `RESEND_API_KEY`, `NOTIFY_EMAIL` et `EMAIL_FROM` avec un expéditeur vérifié. Sans configuration, les demandes sont stockées mais aucun e-mail n'est envoyé.

## Parcours
- Depuis le site, le bouton de réservation conduit au calendrier.
- Une demande crée une indisponibilité temporaire de 24 heures.
- L'acceptation transforme la demande en réservation confirmée.
- Le refus ou l'expiration libère la date.
- L'espace `/admin-reservations.html` permet d'accepter, refuser et bloquer une date.
- La migration crée une contrainte d'unicité partielle pour empêcher plusieurs réservations actives sur une même date.

## Avant toute mise en production
Tester en environnement de prévisualisation : affichage mobile, dates et fuseau horaire, double demande simultanée, expiration après 24 h, acceptation/refus, blocage manuel, connexion et déconnexion administrateur, notifications e-mail et parcours complet.
Ne pas fusionner dans `main` avant validation explicite.
