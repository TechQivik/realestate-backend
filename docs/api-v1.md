# App API: /api/v1

Follows design document sections 7.6, 9 and 19. The website's `/api/...` calls are unchanged.

Every reply is `{ success, data, meta: { requestId }, error }`. On failure `data` is null and `error` is `{ code, message, fields? }`. Show `message`, branch on `code`.

## Signing in

| Call | Body | `data` |
|---|---|---|
| `POST /auth/register` (201) | `email, password` (8+) | `accessToken, refreshToken, expiresIn, user { id, name, email, role }` |
| `POST /auth/login` | `email, password` | same |
| `POST /auth/refresh` | `refreshToken` | `accessToken, refreshToken, expiresIn` |
| `POST /auth/logout` | `refreshToken` | `{ loggedOut: true }` |
| `GET /me`, `PATCH /me` | `name` | `id, name, email, role` |

- Send `Authorization: Bearer <accessToken>`. It lasts 15 minutes and also works on the older `/api/...` calls.
- A refresh token lasts 30 days from its last use and works **once**. Save the new pair before doing anything else, and run one refresh at a time. Sending a used token again signs that device out.
- Logout and a password change end app access at once. A password change ends it on every device. Website logins are not affected and still last 7 days.
- Staff accounts are refused here. They keep using the website.
- Codes: `VALIDATION_ERROR` 400, `INVALID_CREDENTIALS` / `SESSION_EXPIRED` / `UNAUTHENTICATED` 401, `STAFF_ACCOUNT` / `ACCOUNT_DISABLED` 403, `EMAIL_TAKEN` 409.

## Properties (no login)

`GET /properties` takes these optional filters. An unknown filter or a bad value is a 400 that names the field.

| Filter | Values |
|---|---|
| `transactionType` | `SALE` (default), `RENT` |
| `category` | `APARTMENT`, `INDEPENDENT_HOUSE`, `VILLA`, `PLOT`, `COMMERCIAL`; comma list |
| `locality`, `city` | text; both must match the listing's address text |
| `bedrooms` | `2,3` |
| `minPrice`, `maxPrice` | rupees |
| `sort` | `NEWEST` (default), `PRICE_ASC`, `PRICE_DESC` |
| `page`, `limit` | from 1; limit 20 by default, 100 at most |

`data` is a list, and `meta` adds `page, limit, total, totalPages`.

```json
{ "id": "…", "title": "…", "category": "APARTMENT", "transactionType": "SALE", "bedrooms": 2,
  "bathrooms": 2, "areaSqft": 1180, "possession": "Ready to Move", "sample": false,
  "price": { "amount": 6500000, "currency": "INR", "priceUnit": "TOTAL" },
  "location": { "locality": "Velachery" },
  "media": { "coverImage": "https://…", "has360Tour": true }, "listedAt": "2027-01-02T08:00:00.000Z" }
```

`GET /properties/:id` returns the same with `description`, `media.images` (list) and `media.panorama` (URL or null). Anything not approved is a 404.

Where this differs from the document, because of what is stored today:

- The database has one "House/Villa" type, so `VILLA` and `INDEPENDENT_HOUSE` find the same homes and come back as `INDEPENDENT_HOUSE`. `COMMERCIAL` covers the document's office, shop, warehouse and industrial.
- Address is one text field, so `city` only finds listings whose address mentions the city.
- `bathrooms` and `areaSqft` are 0, and `possession` and `description` are empty, when the owner has not stated them. Hide them then. For a plot, `areaSqft` is the land area.
- `sample: true` marks a made-up listing from `samples/`. Label it clearly. It cannot take enquiries.
- Verification and map position are not stored, so they are not returned, and `verifiedOnly` and `RELEVANCE` are refused.

## Saved homes (login needed)

| Call | Body |
|---|---|
| `GET /shortlists` | |
| `POST /shortlists` (201) | `name` |
| `POST /shortlists/:id/items` | `propertyId` |
| `DELETE /shortlists/:id/items/:propertyId` | |

A list is `{ id, name, isDefault, propertyIds, items }`, newest first. `items` are search results as above and leave out homes that are no longer approved. Each buyer always has one default list, and `:id` can be the word `default`. Saving or removing twice is safe.

## Enquiries

Use the existing `POST /api/enquiries` and `GET /api/enquiries` with the access token until `/leads` exists.

## Before the app goes live

- Add `https://localhost` (Android) and `capacitor://localhost` (iOS) to the backend's `CORS_ORIGIN`, next to the website's address and separated by commas.
- Add login rate limiting (section 9.3). It is not included, because it needs the hosting provider's proxy setup to tell visitors apart.
- This release adds two collections, `sessions` and `shortlists`. Nothing existing is migrated.

## Phone login by OTP (proposal, not built)

`POST /auth/otp/request` sends a code; `POST /auth/otp/verify` checks it and returns the same tokens as login, so the app only gains a screen. Codes would be 6 digits, stored hashed, valid for 5 minutes, with 5 tries and a limit per phone number. Email login stays.

Needed first: an SMS provider account, and DLT registration of the business, sender name and message text, which [India requires for these messages](https://www.plivo.com/docs/messaging/concepts/dlt-registration-process). Also decide whether a phone number can join an existing email account.

## Tests

`npm test` starts the real server on a temporary database and never reads `.env` or `MONGO_URL`. It downloads MongoDB on first use. If that is blocked, set `TEST_MONGO_URL` to a local test MongoDB.
