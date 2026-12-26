# EDMA L2 · Referința contractelor

Cum funcționează fiecare contract și fiecare funcție din EDMA L2. Documentul e scris direct din codul sursă (`packages/contracts/src`, ramura `pov-core`, 2 decembrie 2026; actualizat pe 3 decembrie 2026 cu decizia D-31, pe 8 decembrie 2026 cu taxa de răscumpărare a USDvf, decizia D-37, și tot pe 8 decembrie 2026 cu comenzile de piață din `TradeSettlement`, deciziile D-32–D-36 și D-38–D-43) și se citește împreună cu specificația (`EDMA_L2_Specification.md`), unde sunt deciziile și limitele cunoscute.

**Cum e organizat**

- **Partea 1 · Nucleul PoV:** tipuri, administrare, registrul de atestatori și scheme, registrul „o singură revendicare", poarta de verificare, exportul către Ethereum și oglinda de pe Ethereum.
- **Partea 2 · Bani:** USDvf (cu circuitul închis de la lansare), decontarea comerțului, taxele, rezerva de buyback pentru EDM și punțile către Ethereum.
- **Partea 3 · Energie:** serii, registrul de energie, certificate și aplicația de energie.

Fiecare parte se încheie cu fluxuri de la un capăt la altul.

**Convenții.** Tokenul de decontare se numește public „USD Verified", simbol USDvf; în cod, contractul lui se numește încă `EDSD`. Numele de funcții, erori, evenimente și roluri apar exact ca în cod.

**Stare.** Contractele sunt construite și testate local (1767 de teste) și au trecut prin trei review-uri interne. Nu au audit extern și nu sunt instalate pe o rețea publică. Circuitul închis al USDvf (decizia D-30, 2 decembrie 2026) a fost adăugat după aceste review-uri și nu a fost revizuit de ele; testele lui sunt în `test/settlement/EDSDClosedLoop.test.js`. Comenzile de piață (alocări către subfurnizori, aprobări legate de organizații, calea arbitrului, modificarea termenilor) au fost adăugate și ele după aceste review-uri și nu au fost revizuite de ele; au rulat doar în rețeaua Hardhat din proces, nu pe vreun lanț (suita completă cu ele: 2.115 trec, 4 în așteptare, 11 eșuate la rularea completă din 9 decembrie 2026; nouă eșecuri au fost corectate și fișierele lor rulate din nou fără eroare, celelalte două sunt depășiri de timp a două teste de proprietăți din `test/export/PoVExportReview.test.js`, cod neatins de această lucrare, sub încărcarea mașinii).

---

# Partea 1 · Nucleul PoV (dovada verificării)

**Proof-of-Verification (PoV)** este mecanismul prin care EDMA L2 transformă o afirmație despre lumea reală („marfa a fost încărcată pe navă", „contorul a produs 1.250 kWh în fereastra X") într-un fapt permanent pe lanț. Nucleul nu știe nimic despre comenzi, livrări sau energie: verifică afirmații despre orice subiect, iar aplicațiile le dau sens.

Cum funcționează, pe scurt:

- **Aplicații.** Fiecare aplicație (de exemplu decontarea comercială sau aplicația de energie) are un spațiu propriu în registru, identificat printr-un `appId`, cu un proprietar. Proprietarul definește regulile, își admite verificatorii și numește contractele care pot cere verificări („consumatori").
- **Atestatori.** Sunt chei (adrese) ale unor organizații de încredere (inspectori, transportatori, laboratoare, operatori de contoare). Fiecare atestator are o organizație și unul sau mai multe roluri în aplicația care l-a admis. Un atestator semnează o **atestare**: o semnătură EIP-712 peste afirmație, peste rolul în care semnează, peste contractul consumator care o va folosi și peste o fereastră de valabilitate.
- **Scheme.** O schemă spune ce trebuie să conțină o afirmație ca să treacă: ce roluri trebuie să semneze, câte atestări minim, cât de vechi pot fi, ce tip de fapt se dovedește și în ce scop. O schemă nu se mai poate schimba după creare.
- **Cvorum.** O afirmație trece doar dacă fiecare rol cerut e acoperit, numărul minim de atestări e atins, niciun atestator și nicio organizație nu apar de două ori, iar toate semnăturile sunt valide, în termen și făcute de chei active.
- **One-claim (un fapt, o singură dată).** Din schemă și din amprenta faptului se calculează o cheie de unicitate. Registrul `OneClaimLedger` permite o singură înregistrare pe cheie, pentru totdeauna, chiar și după revocare. Așa același conosament nu poate debloca bani de două ori.
- **Înregistrări (records).** Un PASS scrie o înregistrare permanentă: cine, ce, sub ce schemă, cu ce dovezi, când. Înregistrarea poate fi revocată ulterior (statusul devine REVOKED), dar nu ștearsă.
- **Export către Ethereum.** Înregistrările și revocările lor pot fi trimise pe Ethereum (L1) prin mesageria nativă a rollup-ului OP Stack, unde un contract „oglindă" (`PoVMirror`) le face citibile pentru orice contract de pe L1. Drumul este lent (pe o rețea publică, 7 zile pe mesaj, conform specificației §2.4.6) și nu pleacă singur: cineva trebuie să-l declanșeze.

### Ce semnează un atestator (EIP-712)

Tipul semnat, exact ca în cod (`PoVGate.ATTESTATION_TYPEHASH`, `PoVTypes.sol`):

```
Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)
```

`ATTESTATION_TYPEHASH = keccak256("Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)")` (un singur rând, fără spații după virgule).

Domeniul EIP-712: `name` = "EDMA PoV", `version` = "1", `chainId` = lanțul pe care rulează poarta (741 devnet; 7410 testnet și 7411 mainnet, conform specificației), `verifyingContract` = adresa `PoVGate`.

| Câmp | Ce înseamnă |
|---|---|
| `appId` | Spațiul aplicației căreia îi aparține afirmația. O semnătură pentru aplicația A nu valorează nimic în aplicația B. |
| `subject` | Identificatorul evenimentului dovedit, definit de aplicație (de exemplu, pentru comerț, `keccak256(abi.encode(orderId, milestoneId))`). Un subiect poate avea cel mult o înregistrare VALID la un moment dat. |
| `schemaId` | Schema (regulile) sub care trebuie să treacă afirmația. Se semnează id-ul, nu conținutul; de aceea schemele sunt imuabile. |
| `povHash` | Amprenta (hash-ul) dovezilor normalizate. Documentele rămân în afara lanțului. |
| `factHash` | Amprenta faptului concret (acest conosament, acest contor și această fereastră de timp). Împreună cu schema dă cheia de unicitate. |
| `role` | Rolul în care semnează atestatorul (de exemplu inspector, transportator). Trebuie să-l dețină în aplicație. |
| `consumer` | Contractul care va apela `PoVGate.verify` cu atestarea. Nu se trimite separat: poarta folosește apelantul real (`msg.sender`). O atestare făcută pentru alt consumator eșuează. Nu există „orice consumator". |
| `issuedAt` | Momentul semnării, declarat de semnatar (secunde Unix). Nu poate fi în viitor, nu poate fi mai vechi decât permite schema și nu poate fi anterior perioadei active a cheii. |
| `expiresAt` | Momentul după care atestarea nu mai e acceptată. |

Atestatorul trimite, pe lângă semnătură, `(attestor, role, issuedAt, expiresAt)`; dacă oricare dintre aceste valori sau oricare câmp al afirmației se schimbă, semnătura nu mai corespunde (`E_SIG_INVALID`). Digest-ul de semnat se obține cu `PoVGate.attestationDigest(claim, role, consumer, issuedAt, expiresAt)`.

---

## PoVTypes
**Fișier:** `src/libraries/PoVTypes.sol` · **Lanț:** L2 (EDMA) și L1 (Ethereum, folosit de `PoVMirror` și de exemplul de escrow) · **Upgradabil:** nu (bibliotecă de tipuri, fără cod executabil)

**La ce folosește.** Definește vocabularul comun al nucleului PoV: ce este o afirmație, o atestare, o schemă, o înregistrare, un verdict și starea unui atestator. Toate contractele PoV, exportul și aplicațiile folosesc aceleași structuri, deci vorbesc aceeași limbă.

**Cum se leagă de restul.** Importat de `PoVRegistry`, `PoVGate`, `PoVExporter`, `PoVMirror`, de interfețele lor și de aplicații (`TradeSettlement`, `EnergyApplication`).

### Constantă
| Nume | Valoare | Ce înseamnă |
|---|---|---|
| `MAX_ATTESTATIONS` | 16 | Numărul maxim de atestări într-o afirmație; implicit și plafonul pentru `minAttestations` și pentru numărul de roluri cerute de o schemă. |

### Enumerări
**`Outcome` (verdictul porții)**, în ordinea din cod (valoarea numerică în paranteză):

| Valoare | Când apare |
|---|---|
| `PASS` (0) | Afirmația a trecut toate verificările. |
| `FAIL_INCOMPLETE` (1) | Schemă lipsă sau inactivă (`E_SCHEMA_NOT_FOUND`), tip de fapt partajat nepermis aplicației (`E_FACT_TYPE_NOT_ALLOWED`), prea puține atestări, rol cerut neacoperit. |
| `FAIL_SIG` (2) | Semnătură greșită (sau făcută pentru alt consumator), semnatar neadmis în aplicație, neaprobat de rețea pentru un tip de fapt partajat, rol nedeținut. |
| `FAIL_CONFLICT` (3) | Același atestator de două ori sau doi atestatori ai aceleiași organizații. |
| `FAIL_DUPLICATE` (4) | Subiectul are deja o înregistrare VALID sau cheia de unicitate a faptului a fost revendicată vreodată: cheia rămâne revendicată pentru totdeauna, și după ce înregistrarea care a folosit-o a fost revocată (REVOKED). |
| `FAIL_STALE` (5) | Atestare expirată, încă nevalabilă, mai veche decât permite schema sau datată înainte de începutul perioadei active a cheii. |
| `FAIL_PENDING_FUNDS` (6) | Rezervat aplicațiilor; poarta nu îl întoarce niciodată. |
| `FAIL_REVOKED` (7) | Atestator suspendat sau revocat (de aplicație sau la nivel de rețea). |

**`RecordStatus`:** `NONE` (nu există), `VALID`, `REVOKED`.
**`AttestorStatus`:** `NONE` (neadmis), `ACTIVE`, `SUSPENDED`, `REVOKED`.

### Structuri
**`Claim` (afirmația)** — toate câmpurile sunt acoperite de semnătura fiecărui atestator: `appId`, `subject`, `schemaId`, `povHash`, `factHash` (vezi tabelul de mai sus).

**`Attestation` (declarația unui atestator):**
- `attestor` — adresa cheii care a semnat;
- `role` — rolul în care semnează;
- `issuedAt`, `expiresAt` — fereastra de valabilitate;
- `signature` — semnătura EIP-712. Consumatorul nu e câmp aici: e apelantul lui `verify`.

**`Schema` (regulile, deținute de o aplicație):**
- `requiredRoles` — rolurile care trebuie acoperite, fiecare de o atestare distinctă; între 1 și 16, nenule, fără dubluri;
- `minAttestations` — minimul de atestări; cel puțin câte roluri cerute sunt și cel mult 16;
- `maxAgeSeconds` — o atestare e „veche" când momentul curent depășește `issuedAt + maxAgeSeconds`; minim 60 de secunde;
- `factType` — felul faptului (de exemplu `keccak256("BILL_OF_LADING")`);
- `purpose` — scopul folosirii faptului (de exemplu `keccak256("ON_BOARD")`); același fapt poate susține o înregistrare per scop;
- `globalFact` — `true`: unicitatea e comună tuturor aplicațiilor (tipul și perechea (tip, scop) trebuie înregistrate la nivel de rețea, iar fiecare atestator trebuie aprobat de rețea pentru tip); `false`: unicitatea e locală aplicației;
- `active` — dacă schema mai acceptă afirmații.

**`Record` (rezultatul permanent al unui PASS):** `recordId`, `appId`, `subject`, `schemaId`, `povHash`, `factHash`, `uniquenessKey`, `attestorsHash` (= `keccak256(abi.encode(address[] attestors, bytes32[] roles))`, adică cine a semnat și în ce rol, în ordinea trimiterii), `consumer` (contractul care a verificat), `verifiedAt` (ora blocului), `status`.

**`Result` (ce întoarce `verify`):** `outcome`, `recordId` (zero la eșec), `uniquenessKey`, `reason` (un cod `E_*` sau „PASS").

**`AttestorInfo` (un atestator, văzut dintr-o aplicație):** `orgId` (identitatea organizației, de exemplu hash al LEI; niciodată zero), `status` (în aplicație), `networkSuspended` (suspendare la nivel de rețea), `admittedAt`, `passCount`, `failCount`, `reversalCount`.

---

## PermanentAdmin
**Fișier:** `src/settlement/PermanentAdmin.sol` · **Lanț:** L2 (EDMA) și L1 (Ethereum, prin `L1EDSD`) · **Upgradabil:** nu (clasă de bază abstractă)

**La ce folosește.** Este o clasă de bază pentru contractele cu roluri (OpenZeppelin `AccessControlDefaultAdminRules`, versiunea 5.6.1 instalată). Garantează că un contract are mereu un administrator: rolul de administrator poate fi predat altcuiva, dar nu poate fi abandonat și nu poate fi trimis la adresa zero. Motivul: la aceste contracte cine pune pauză nu poate scoate pauza, doar administratorul; fără administrator, o pauză ar deveni permanentă și niciun rol n-ar mai putea fi acordat sau retras.

**Cum se leagă de restul.** Moștenit de `EDSD`, `TradeSettlement`, `L1EDSD`, `FeeRouter` și `BurnReserve`. Nu este folosit de nucleul PoV propriu-zis (registrul și poarta au propriul model de administrare). Contractul derivat trimite `(adminDelay, admin)` către constructorul OpenZeppelin.

**Roluri și cine le deține.**
| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (un singur deținător) | Acordă și retrage celelalte roluri; începe, anulează predarea rolului; programează schimbarea întârzierii de predare (max. 30 de zile) | Nu poate renunța la rol; nu-l poate preda adresei zero; nu-l poate acorda sau retrage direct prin `grantRole`/`revokeRole` |
| Orice alt rol | Deținătorul poate renunța la el | — |

**Ce ține minte (stare).** Administratorul curent, administratorul în așteptare și momentul de la care poate accepta, întârzierea de predare și o eventuală schimbare programată a ei (toate în OpenZeppelin).

**Constantă:** `MAX_DEFAULT_ADMIN_DELAY` = 30 de zile.

### Funcții care schimbă starea

#### `constructor()` (rulează după constructorul OpenZeppelin)
- **Ce face:** citește întârzierea stabilită și o verifică.
- **Când refuză:** întârziere peste 30 de zile → `DefaultAdminDelayTooLong(delay, max)`. Admin zero → `AccessControlInvalidDefaultAdmin` (OpenZeppelin).

#### `changeDefaultAdminDelay(newDelay)`
- **Cine o poate apela:** administratorul.
- **Ce face, pas cu pas:** 1. verifică rolul de administrator (OpenZeppelin); 2. refuză o valoare peste 30 de zile; 3. lasă OpenZeppelin să programeze schimbarea (o creștere intră în vigoare după cel mult 5 zile, `defaultAdminDelayIncreaseWait`; o scădere după diferența dintre cele două întârzieri).
- **Când refuză:** apelant fără rol → `AccessControlUnauthorizedAccount` (verificat primul, oricare ar fi valoarea cerută); valoare peste 30 de zile → `DefaultAdminDelayTooLong`.
- **Ce evenimente emite:** `DefaultAdminDelayChangeScheduled` (și eventual `DefaultAdminDelayChangeCanceled`).
- **De reținut:** fără plafon, o întârziere absurdă (OpenZeppelin acceptă până la 2^48 secunde) ar îngheța rolul la deținătorul curent.

#### `beginDefaultAdminTransfer(newAdmin)`
- **Cine o poate apela:** administratorul.
- **Ce face:** 1. refuză adresa zero; 2. programează predarea către `newAdmin`, acceptabilă după întârzierea curentă.
- **Când refuză:** `newAdmin` zero → `DefaultAdminRequired`; apelant fără rol → `AccessControlUnauthorizedAccount`.
- **Ce evenimente emite:** `DefaultAdminTransferScheduled` (și `DefaultAdminTransferCanceled` dacă înlocuiește o predare în curs).

#### `renounceRole(role, account)`
- **Cine o poate apela:** deținătorul rolului, pentru el însuși.
- **Ce face:** 1. refuză dacă rolul e `DEFAULT_ADMIN_ROLE`; 2. altfel renunță la rol (OpenZeppelin cere `account == msg.sender`).
- **Când refuză:** rolul de admin → `DefaultAdminRequired`; alt cont → `AccessControlBadConfirmation`.
- **Ce evenimente emite:** `RoleRevoked`.

#### Moștenite din OpenZeppelin, nemodificate
- `acceptDefaultAdminTransfer()` — noul admin acceptă după expirarea întârzierii (`AccessControlInvalidDefaultAdmin` dacă nu e el, `AccessControlEnforcedDefaultAdminDelay` dacă e prea devreme); emite `RoleRevoked`/`RoleGranted`.
- `cancelDefaultAdminTransfer()` — administratorul anulează predarea în curs; emite `DefaultAdminTransferCanceled`.
- `rollbackDefaultAdminDelay()` — administratorul anulează schimbarea programată a întârzierii; emite `DefaultAdminDelayChangeCanceled`.
- `grantRole(role, account)` / `revokeRole(role, account)` — administratorul rolului acordă/retrage; pentru `DEFAULT_ADMIN_ROLE` ambele revin cu `AccessControlEnforcedDefaultAdminRules`.

### Funcții de citire
| Funcție | Ce întoarce |
|---|---|
| `MAX_DEFAULT_ADMIN_DELAY()` | 30 de zile (în secunde). |
| `defaultAdmin()` / `owner()` | Administratorul curent; niciodată zero după construcție. |
| `pendingDefaultAdmin()` | Administratorul în așteptare și momentul de la care poate accepta. |
| `defaultAdminDelay()` / `pendingDefaultAdminDelay()` | Întârzierea curentă / cea programată și momentul intrării în vigoare. |
| `defaultAdminDelayIncreaseWait()` | 5 zile. |
| `hasRole`, `getRoleAdmin` | Standard OpenZeppelin. |

### Limite și lucruri de știut
- Garanția este doar pentru rolul de admin. O acordare de rol făcută de admin are efect imediat; întârzierea protejează doar predarea rolului de admin.
- `EnergyApplication` nu moștenește această clasă, ci reimplementează aceleași reguli în propriul cod.

---

## PoVRegistry
**Fișier:** `src/pov/PoVRegistry.sol` (interfață: `src/interfaces/IPoVRegistry.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este „cartea funciară" a sistemului PoV: ține evidența aplicațiilor, a proprietarilor lor, a contractelor consumator, a schemelor și a atestatorilor fiecărei aplicații. Tot aici rețeaua (administratorul de rețea) păstrează un minim comun pentru toți: fiecare atestator are o organizație, cifre publice de performanță și poate fi suspendat în toate aplicațiile deodată. Pentru faptele partajate între aplicații, tot rețeaua decide cine le poate folosi, în ce scopuri și cu ce chei.

**Cum se leagă de restul.** `PoVGate` îl citește la fiecare verificare (`claimContext`, `attestorContext`) și este singurul care scrie cifrele atestatorilor (`recordPasses`, `recordFail`, `recordReversal`). Poarta citește tot de aici administratorul de rețea și gardianul (pentru `pause`, `unpause`, `revoke`). `PoVExporter.setMirror` citește administratorul de rețea. Registrul nu apelează niciun alt contract.

**Roluri și cine le deține.**
| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| Administrator de rețea (`networkAdmin`, o adresă; pe rețele publice, un Safe) | Înregistrează aplicații (când înregistrarea e închisă), deschide/închide înregistrarea, (dez)activează o aplicație, setează poarta o singură dată, numește gardianul, gestionează tipurile de fapt partajate (înregistrare, aplicații permise, scopuri, chei aprobate), suspendă o cheie în toată rețeaua; predă rolul în doi pași | Nu poate crea scheme sau admite atestatori într-o aplicație, nu poate crea înregistrări, nu poate elibera o cheie de unicitate |
| Proprietar de aplicație (per `appId`) | Numește consumatori, creează și dezactivează scheme, admite atestatori, îi suspendă sau revocă; predă aplicația în doi pași | Nu poate modifica o schemă existentă, nu poate reactiva o schemă sau o cheie suspendată, nu poate aproba chei pentru fapte partajate, nu poate inventa scopuri pentru fapte partajate, nu poate ridica o suspendare de rețea |
| Poarta (`gate`, setată o singură dată) | Scrie cifrele atestatorilor (treceri, eșecuri, revocări) | Nimic altceva |
| Gardian (`guardian`) | Nimic în registru; poate doar pune pauză porții (în `PoVGate`) | Nu poate scoate pauza, nu poate schimba nimic |
| Oricine | Înregistrează o aplicație doar dacă `openRegistration` e activ | — |

**Ce ține minte (stare).**
- administratorul de rețea și succesorul în așteptare; adresa porții; gardianul; dacă înregistrarea e deschisă;
- pentru fiecare aplicație: proprietarul, succesorul în așteptare, dacă e activă, consumatorii permiși, schemele;
- pentru fiecare (aplicație, atestator): organizația, statusul, momentul admiterii, cele trei contoare; rolurile deținute;
- pentru fiecare cheie: dacă e suspendată în rețea și momentul ultimei ridicări a suspendării;
- pentru fiecare tip de fapt partajat: dacă e înregistrat, ce aplicații îl pot folosi, ce scopuri are, ce chei sunt aprobate și de când.

**Constante:** `MIN_MAX_AGE_SECONDS` = 60; `MAX_ATTESTATIONS` = 16.

### Funcții care schimbă starea

#### `constructor(networkAdmin_)`
- **Ce face:** setează administratorul de rețea inițial.
- **Când refuză:** adresă zero → `ZeroAddress`.
- **Ce evenimente emite:** `NetworkAdminChanged(0, networkAdmin_)`.

#### `transferNetworkAdmin(newAdmin)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** 1. notează `newAdmin` ca succesor în așteptare. Nimic nu se schimbă până acceptă acesta. Zero anulează predarea.
- **Când refuză:** alt apelant → `NotNetworkAdmin(caller)`.
- **Ce evenimente emite:** `NetworkAdminTransferStarted(current, pending)`.
- **De reținut:** fără întârziere (doar doi pași).

#### `acceptNetworkAdmin()`
- **Cine o poate apela:** succesorul în așteptare.
- **Ce face:** 1. verifică apelantul; 2. îl face administrator; 3. golește succesorul.
- **Când refuză:** apelantul nu e succesorul (sau nu există unul) → `NotPendingNetworkAdmin`.
- **Ce evenimente emite:** `NetworkAdminChanged(previous, new)`.

#### `setGate(gate_)`
- **Cine o poate apela:** administratorul de rețea, o singură dată.
- **Ce face:** verifică faptul că poarta indicată folosește chiar acest registru (îi citește `registry()`) și o fixează ca singura care poate scrie cifrele atestatorilor.
- **Când refuză:** `NotNetworkAdmin`; adresă zero → `ZeroAddress`; deja setată → `GateAlreadySet`; `registry()` al porții nu este acest registru, sau adresa nu are o asemenea funcție (inclusiv o adresă fără cod) → `GateRegistryMismatch(gate)`.
- **Ce evenimente emite:** `GateSet`.
- **De reținut:** poarta se instalează după registru și îl primește în constructor, deci verificarea e posibilă la `setGate`; scriptul de instalare o repetă. Nu se mai poate schimba.

#### `setGuardian(guardian_)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** numește, înlocuiește sau (cu zero) elimină gardianul. Dreptul de pauză urmează registrul: un gardian înlocuit îl pierde imediat.
- **Când refuză:** `NotNetworkAdmin`.
- **Ce evenimente emite:** `GuardianSet`.

#### `setOpenRegistration(open)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** deschide sau închide înregistrarea de aplicații pentru oricine. Implicit închisă (decizia D-25).
- **Când refuză:** `NotNetworkAdmin`.
- **Ce evenimente emite:** `OpenRegistrationSet`.

#### `registerFactType(factType, registered)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** înregistrează (sau scoate din registru) un tip de fapt cu unicitate comună tuturor aplicațiilor.
- **Când refuză:** `NotNetworkAdmin`; `factType` zero → `ZeroValue`.
- **Ce evenimente emite:** `FactTypeRegistered`.
- **De reținut:** scoaterea din registru oprește imediat verificările prin schemele globale existente pe acel tip (verificarea 1b din poartă); înregistrările deja făcute rămân. Scoaterea nu șterge nimic: permisiunile aplicațiilor și aprobările cheilor rămân salvate și revin, cu vechiul `approvedSince`, dacă tipul e înregistrat din nou. Ca să începeți de la zero, retrageți-le întâi (`setFactTypeApplication(…, false)`, `setFactTypeAttestor(…, false)`, acceptate și cât tipul e neînregistrat), apoi reînregistrați tipul (D-31).

#### `setFactTypeApplication(factType, appId, allowed)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** permite sau interzice unei aplicații să folosească un tip de fapt partajat.
- **Când refuză:** `NotNetworkAdmin`; permisiune (`allowed = true`) pe un tip neînregistrat → `FactTypeNotRegistered(factType)`; aplicație inexistentă → `ApplicationNotFound`. Retragerea (`allowed = false`) e acceptată și pe un tip neînregistrat (D-31).
- **Ce evenimente emite:** `FactTypeApplicationSet`.
- **De reținut:** e verificată și la crearea schemei, și la fiecare verificare; retragerea permisiunii oprește schemele globale ale aplicației până la restabilire.

#### `registerFactPurpose(factType, purpose)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** înregistrează un scop pentru un tip de fapt partajat. Permanent: nu există funcție de ștergere; a doua înregistrare nu schimbă nimic, dar emite din nou.
- **Când refuză:** `NotNetworkAdmin`; tip neînregistrat → `FactTypeNotRegistered(factType)`; `purpose` zero → `ZeroValue`.
- **Ce evenimente emite:** `FactPurposeRegistered`.
- **De reținut:** fără scopuri controlate de rețea, o a doua aplicație ar putea refolosi același fapt sub un scop scris altfel.

#### `setFactTypeAttestor(factType, attestor, approved)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** 1. verifică tipul și cheia; 2. la trecerea din „neaprobat" în „aprobat" notează momentul (`approvedSince`); 3. salvează aprobarea.
- **Când refuză:** `NotNetworkAdmin`; aprobare (`approved = true`) pe un tip neînregistrat → `FactTypeNotRegistered(factType)`; cheie zero → `ZeroAddress`. Retragerea (`approved = false`) e acceptată și pe un tip neînregistrat (D-31).
- **Ce evenimente emite:** `FactTypeAttestorSet`.
- **De reținut:** sub o schemă globală, fiecare atestator trebuie să fie și admis de aplicație, și aprobat aici; ce a semnat cheia cu `issuedAt` anterior aprobării nu contează. Rest acceptat: o semnătură făcută cât aprobarea era retrasă, dar post-datată după restabilire, va fi acceptată. Dacă cheia ar putea fi compromisă, nu restabiliți aprobarea, aprobați o cheie nouă.

#### `setNetworkSuspended(attestor, suspended, reason)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** 1. la ridicarea unei suspendări existente notează momentul (`networkSuspensionLiftedAt`); 2. setează indicatorul de suspendare. Funcționează și pentru chei neadmise nicăieri.
- **Când refuză:** `NotNetworkAdmin`; cheie zero → `ZeroAddress`.
- **Ce evenimente emite:** `AttestorNetworkSuspended(attestor, suspended, reason)`.
- **De reținut:** după ridicare, tot ce e datat înainte de ridicare e refuzat în toate aplicațiile. Rest acceptat: o semnătură făcută în timpul suspendării, dar datată după ridicare, va fi acceptată. Pentru o cheie posibil compromisă: nu ridicați suspendarea; aplicațiile revocă cheia și admit una nouă.

#### `setApplicationActive(appId, active)`
- **Cine o poate apela:** administratorul de rețea.
- **Ce face:** (dez)activează o aplicație. O aplicație inactivă nu mai poate cere verificări (`NotConsumer` în poartă).
- **Când refuză:** `NotNetworkAdmin`; aplicație inexistentă → `ApplicationNotFound`.
- **Ce evenimente emite:** `ApplicationStatusChanged`.

#### `registerApplication(appId, owner, name)`
- **Cine o poate apela:** administratorul de rețea; oricine dacă înregistrarea e deschisă.
- **Ce face:** 1. verificări; 2. creează aplicația, activă, cu proprietarul dat.
- **Când refuză:** înregistrare închisă și apelantul nu e admin → `NotAuthorizedToRegister`; `appId` zero → `ZeroValue`; proprietar zero → `ZeroAddress`; id folosit → `ApplicationExists`.
- **Ce evenimente emite:** `ApplicationRegistered(appId, owner, name)`.
- **De reținut:** `name` apare doar în eveniment, nu e stocat.

#### `transferApplication(appId, newOwner)`
- **Cine o poate apela:** proprietarul aplicației.
- **Ce face:** notează succesorul; zero anulează. Proprietarul curent își păstrează toate puterile până la acceptare.
- **Când refuză:** aplicație inexistentă → `ApplicationNotFound`; alt apelant → `NotApplicationOwner`.
- **Ce evenimente emite:** `ApplicationTransferStarted`.

#### `acceptApplication(appId)`
- **Cine o poate apela:** succesorul în așteptare.
- **Ce face:** îl face proprietar și golește succesorul.
- **Când refuză:** `ApplicationNotFound`; apelantul nu e succesorul → `NotPendingApplicationOwner`.
- **Ce evenimente emite:** `ApplicationOwnerChanged`.

#### `setConsumer(appId, consumer, allowed)`
- **Cine o poate apela:** proprietarul aplicației.
- **Ce face:** permite sau interzice unui contract să apeleze `PoVGate.verify` pentru aplicație.
- **Când refuză:** `ApplicationNotFound`; `NotApplicationOwner`; adresă zero → `ZeroAddress`.
- **Ce evenimente emite:** `ConsumerSet`.
- **De reținut:** un consumator nou are nevoie de atestări semnate pentru el; nu le poate folosi pe ale altuia.

#### `setSchema(appId, schemaId, schema)`
- **Cine o poate apela:** proprietarul aplicației.
- **Ce face, pas cu pas:**
  1. `schemaId` nenul și nefolosit;
  2. între 1 și 16 roluri cerute, niciunul zero, fără dubluri;
  3. `minAttestations` ≥ numărul de roluri și ≤ 16;
  4. `maxAgeSeconds` ≥ 60;
  5. `factType` și `purpose` nenule;
  6. dacă `globalFact`: tipul e înregistrat, aplicația e permisă pentru tip și perechea (tip, scop) e înregistrată;
  7. salvează schema, mereu ca activă (câmpul `active` primit e ignorat).
- **Când refuză:** `ApplicationNotFound`, `NotApplicationOwner`, `ZeroValue` (id zero), `SchemaExists`, `SchemaNoRequiredRoles`, `SchemaTooManyRoles`, `SchemaZeroRole`, `SchemaDuplicateRole`, `SchemaMinAttestationsTooLow`, `SchemaMinAttestationsTooHigh`, `SchemaMaxAgeTooLow`, `SchemaZeroFactType`, `SchemaZeroPurpose`, `SchemaFactTypeNotRegistered`, `SchemaFactTypeNotAllowed`, `SchemaPurposeNotRegistered`.
- **Ce evenimente emite:** `SchemaSet(appId, schemaId, factType, purpose, globalFact)`.
- **De reținut:** o schemă nu se mai schimbă niciodată, pentru că atestatorii semnează id-ul, nu conținutul. O versiune nouă cere un id nou. O schemă respinsă lasă id-ul liber.

#### `deactivateSchema(appId, schemaId)`
- **Cine o poate apela:** proprietarul aplicației.
- **Ce face:** marchează schema inactivă. Definitiv.
- **Când refuză:** `ApplicationNotFound`; `NotApplicationOwner`; schemă inexistentă → `SchemaNotFound(appId, schemaId)`; deja inactivă → `SchemaNotActive`.
- **Ce evenimente emite:** `SchemaDeactivated`.

#### `admitAttestor(appId, attestor, orgId, roles)`
- **Cine o poate apela:** proprietarul aplicației.
- **Ce face:** 1. verificări; 2. salvează organizația, statusul `ACTIVE` și momentul admiterii (începutul perioadei active); 3. acordă rolurile.
- **Când refuză:** `ApplicationNotFound`; `NotApplicationOwner`; cheie zero → `ZeroAddress`; `orgId` zero → `ZeroValue`; fără roluri → `AttestorNoRoles`; cheie deja admisă (în orice status) → `AttestorAlreadyAdmitted`; un rol zero → `ZeroValue`.
- **Ce evenimente emite:** `AttestorAdmitted(appId, attestor, orgId, roles)`.
- **De reținut:** organizația și rolurile nu se mai pot modifica după admitere. O cheie suspendată sau revocată nu poate fi readmisă: organizația revine cu o cheie nouă.

#### `setAttestorStatus(appId, attestor, status, reason)`
- **Cine o poate apela:** proprietarul aplicației.
- **Ce face:** schimbă statusul doar într-o direcție: ACTIVE → SUSPENDED, ACTIVE → REVOKED, SUSPENDED → REVOKED.
- **Când refuză:** `ApplicationNotFound`; `NotApplicationOwner`; țintă `NONE` → `InvalidAttestorStatus`; cheie neadmisă → `AttestorNotFound`; cheie revocată → `AttestorIsRevoked`; SUSPENDED → ACTIVE → `ReinstatementNotAllowed`.
- **Ce evenimente emite:** `AttestorStatusChanged(appId, attestor, status, reason)`.
- **De reținut:** nu există reactivare, pentru că `issuedAt` e scris de semnatar și o cheie suspendată ar putea post-data semnături. Repetarea statusului curent (ACTIVE pe ACTIVE, SUSPENDED pe SUSPENDED) nu schimbă nimic, dar emite.

#### `recordPasses(appId, attestors[])` / `recordFail(appId, attestor)` / `recordReversal(appId, attestor)`
- **Cine o poate apela:** doar poarta.
- **Ce face:** crește cu 1 `passCount` (pentru toți atestatorii unei afirmații), `failCount` sau `reversalCount`. (Varianta pentru un singur atestator, `recordPass`, nu era apelată de poartă și a fost eliminată prin D-31.)
- **Când refuză:** alt apelant → `NotGate`; atestator neadmis în aplicație → `AttestorNotFound`.
- **Ce evenimente emite:** niciunul (cifrele se citesc cu `getAttestor`).
- **De reținut:** cifrele sunt doar informative; nimic nu suspendă automat un atestator pe baza lor.

### Funcții de citire
| Funcție | Ce întoarce |
|---|---|
| `MIN_MAX_AGE_SECONDS()` | 60. |
| `MAX_ATTESTATIONS()` | 16. |
| `networkAdmin()` / `pendingNetworkAdmin()` | Administratorul de rețea / succesorul în așteptare (zero dacă nu e). |
| `gate()` | Poarta (zero până la `setGate`). |
| `openRegistration()` | Dacă oricine poate înregistra aplicații. |
| `guardian()` | Gardianul (zero dacă nu e). |
| `applicationOwner(appId)` / `pendingApplicationOwner(appId)` | Proprietarul / succesorul în așteptare. |
| `isApplicationActive(appId)` | Dacă aplicația e activă. |
| `isConsumer(appId, consumer)` | Dacă adresa e consumator al aplicației. |
| `isFactTypeRegistered(factType)` | Dacă tipul e înregistrat ca partajat. |
| `isFactTypeAllowed(factType, appId)` | Tip înregistrat și aplicația permisă pentru el. |
| `isFactPurposeRegistered(factType, purpose)` | Dacă scopul există pentru tipul partajat. |
| `isFactTypeAttestor(factType, attestor)` | Tip înregistrat și cheia aprobată acum pentru el. |
| `approvedSince(factType, attestor)` | Momentul ultimei aprobări a cheii pentru tip (zero dacă niciodată); rămâne și după retragere. |
| `getSchema(appId, schemaId)` | Schema (goală și inactivă dacă nu există). |
| `getAttestor(appId, attestor)` | Organizație, status în aplicație, suspendare de rețea, momentul admiterii, cele trei contoare. |
| `hasRole(appId, attestor, role)` | Dacă cheia deține rolul în aplicație. |
| `isAttestorActive(appId, attestor)` | ACTIVE în aplicație și nesuspendată în rețea. |
| `activeSince(appId, attestor)` | Începutul perioadei active: cel mai târziu dintre admitere și ultima ridicare a suspendării de rețea; zero pentru o cheie neadmisă. |
| `networkSuspensionLiftedAt(attestor)` | Ultima ridicare a unei suspendări de rețea (zero dacă niciuna). |
| `claimContext(appId, schemaId, consumer)` | Pentru poartă, într-un singur apel: dacă apelantul e consumator al unei aplicații active, dacă tipul de fapt e permis (pentru schemele globale) și schema. |
| `attestorContext(appId, attestor, role, sharedFactType)` | Pentru poartă: organizația, statusul, suspendarea de rețea, rolul, aprobarea de rețea (adevărat pentru scheme locale) și începutul perioadei active (pentru tipuri partajate include și `approvedSince`). |

### Evenimente
| Eveniment | Când apare |
|---|---|
| `NetworkAdminTransferStarted` | Adminul de rețea numește un succesor (sau anulează cu zero). |
| `NetworkAdminChanged` | La instalare și când succesorul acceptă. |
| `GateSet` | Poarta a fost fixată. |
| `GuardianSet` | Gardian numit, schimbat sau eliminat. |
| `OpenRegistrationSet` | Înregistrarea deschisă/închisă. |
| `ApplicationRegistered` | Aplicație nouă. |
| `ApplicationTransferStarted` / `ApplicationOwnerChanged` | Predarea unei aplicații: început / acceptare. |
| `ApplicationStatusChanged` | Aplicație (dez)activată. |
| `ConsumerSet` | Consumator permis/interzis. |
| `SchemaSet` / `SchemaDeactivated` | Schemă creată / dezactivată. |
| `AttestorAdmitted` / `AttestorStatusChanged` | Atestator admis / suspendat sau revocat. |
| `AttestorNetworkSuspended` | Suspendare de rețea pusă sau ridicată. |
| `FactTypeRegistered`, `FactTypeApplicationSet`, `FactPurposeRegistered`, `FactTypeAttestorSet` | Schimbări la tipurile de fapt partajate. |

### Limite și lucruri de știut
- Nu are pauză proprie; pauza e în poartă.
- Ambele predări (admin de rețea, proprietar de aplicație) sunt în doi pași, fără întârziere.
- Ce nu se poate schimba după instalare: poarta (după `setGate`), orice schemă creată, organizația și rolurile unui atestator, scopurile înregistrate.
- Atestatorii nu depun garanții (decizia D-11); nu există suspendare automată.
- Gardianul de rețea și dreptul de a revoca orice înregistrare dau administratorului de rețea putere de oprire asupra oricărei aplicații; nu îi dau putere de a crea înregistrări sau de a elibera chei.

---

## OneClaimLedger
**Fișier:** `src/pov/OneClaimLedger.sol` (interfață: `src/interfaces/IOneClaimLedger.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este registrul „un fapt, o singură dată". Pentru fiecare cheie de unicitate notează înregistrarea care a folosit-o. O cheie folosită nu mai e eliberată niciodată, nici dacă înregistrarea e revocată (decizia D-23). Acesta e motivul pentru care nucleul PoV stă pe un lanț propriu: semnăturile se pot verifica oriunde, dar doar un singur registru poate spune că un fapt nu a mai fost folosit.

**Cum se leagă de restul.** Doar `PoVGate` scrie (`claim`) și citește (`isClaimed`) la fiecare verificare. Ordinea de instalare: Registru → Ledger → Poartă, apoi cel care a instalat ledger-ul fixează poarta.

**Roluri și cine le deține.**
| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `deployer` (cine a instalat contractul) | Fixează poarta o singură dată | Nimic altceva, niciodată |
| Poarta | Revendică o cheie pentru o înregistrare | Nu poate elibera sau rescrie o cheie |

**Ce ține minte (stare).** Instalatorul (imuabil), poarta, numărul total de chei revendicate, maparea cheie → înregistrare.

### Funcții care schimbă starea

#### `setGate(gate_)`
- **Cine o poate apela:** `deployer`, o singură dată.
- **Ce face:** verifică faptul că poarta numește acest ledger (`gate.ledger()` trebuie să fie adresa ledger-ului), apoi fixează poarta.
- **Când refuză:** alt apelant → `NotDeployer`; zero → `ZeroAddress`; deja setată → `GateAlreadySet`; o adresă fără `ledger()` sau a cărei `ledger()` e alt ledger → `GateLedgerMismatch(gate)` (D-31, la fel ca `PoVRegistry.setGate` cu `GateRegistryMismatch`).
- **Ce evenimente emite:** `GateSet`.

#### `claim(uniquenessKey, recordId, appId)`
- **Cine o poate apela:** doar poarta.
- **Ce face:** 1. verificări; 2. leagă cheia de înregistrare; 3. crește `claimCount`.
- **Când refuză:** alt apelant → `NotGate`; `recordId` zero → `ZeroRecordId`; cheie deja folosită → `AlreadyClaimed(key, recordId existent)`.
- **Ce evenimente emite:** `FactClaimed(uniquenessKey, recordId, appId)`.
- **De reținut:** `appId` servește doar evenimentului; nu e verificat.

### Funcții de citire
| Funcție | Ce întoarce |
|---|---|
| `isClaimed(key)` | Dacă cheia a fost folosită. |
| `claimedBy(key)` | Înregistrarea care a folosit cheia (zero dacă e liberă). |
| `claimCount()` | Câte chei au fost folosite în total. |
| `gate()` | Poarta. |
| `deployer()` | Instalatorul. |

### Evenimente
| Eveniment | Când apare |
|---|---|
| `GateSet` | Poarta fixată. |
| `FactClaimed` | La fiecare PASS (o cheie nouă folosită). |

### Limite și lucruri de știut
- Fără pauză, fără administrator. Nu există nicio cale de a elibera o cheie.
- Până la `setGate`, ledger-ul nu poate fi folosit. O poartă construită pe alt ledger e refuzată (`GateLedgerMismatch`); o poartă potrivită, dar nedorită, nu mai poate fi schimbată: ledger-ul trebuie reinstalat.

---

## PoVGate
**Fișier:** `src/pov/PoVGate.sol` (interfață: `src/interfaces/IPoVGate.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este „poarta" prin care trece orice afirmație. Un contract consumator al unei aplicații îi trimite afirmația și semnăturile atestatorilor; poarta verifică totul în ordine și întoarce verdictul în același apel. La PASS scrie o înregistrare permanentă, legată de aplicație, subiect și consumator, și revendică faptul în `OneClaimLedger`. Tot aici se revocă înregistrările și se oprește sistemul în caz de urgență.

**Cum se leagă de restul.** Apelată de consumatori (`TradeSettlement`, `EnergyApplication`, consumatori terți) prin `verify`. Ea apelează `PoVRegistry` (citiri de context și scrierea cifrelor) și `OneClaimLedger` (`isClaimed`, `claim`). `PoVExporter` citește din ea înregistrările (`getRecord`, `recordHash`, `getRecordAttestors`, `RECORD_VERSION`). Registrul și ledger-ul sunt imuabile în poartă.

**Roluri și cine le deține.**
| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| Consumator al unei aplicații active (din registru) | Apelează `verify` pentru acea aplicație | Nu poate crea înregistrări în alt spațiu; nu poate folosi atestări semnate pentru alt consumator |
| Proprietarul aplicației | Revocă înregistrările aplicației | Nu poate elibera cheia de unicitate, nu poate reactiva o înregistrare |
| Administrator de rețea | Revocă orice înregistrare; pune și scoate pauza | Nu poate crea sau modifica înregistrări |
| Gardian (din registru) | Pune pauză | Nu poate scoate pauza, nu poate revoca |

**Ce ține minte (stare).**
- registrul și ledger-ul (imuabile); contorul de înregistrări `recordCount`; starea de pauză;
- fiecare înregistrare (fără id, care e cheia, și fără `attestorsHash`, care se calculează la citire), cu numărul de atestări;
- lista (atestator, rol) a fiecărei înregistrări, în ordinea trimiterii, scrisă o dată;
- înregistrarea curentă a fiecărui (aplicație, subiect);
- digest-urile atestărilor al căror eșec a fost deja numărat (ca să nu fie numărat de două ori).

**Constante:**
| Nume | Valoare |
|---|---|
| `MAX_ATTESTATIONS` | 16 |
| `RECORD_VERSION` | 1 |
| `ATTESTATION_TYPEHASH` | `keccak256("Attestation(bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 role,address consumer,uint64 issuedAt,uint64 expiresAt)")` |
| `RECORD_TYPEHASH` | `keccak256("PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject,bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash,address consumer,uint64 verifiedAt)")` |
| Domeniu EIP-712 | name "EDMA PoV", version "1" |

### Funcții care schimbă starea

#### `constructor(registry_, ledger_)`
- **Ce face:** fixează registrul și ledger-ul pentru totdeauna și domeniul EIP-712.
- **Când refuză:** oricare zero → `ZeroAddress`.

#### `verify(claim, attestations[])`
- **Cine o poate apela:** un consumator înregistrat al `claim.appId`, cu aplicația activă.
- **Ce face, pas cu pas:** întâi trei erori ale apelantului, care anulează tranzacția:
  1. poarta e în pauză → `GatePaused`;
  2. apelantul nu e consumator al unei aplicații active → `NotConsumer(appId, caller)`;
  3. peste 16 atestări → `TooManyAttestations(given, 16)`.

  Apoi verificările propriu-zise; prima care eșuează dă verdictul, **fără** a anula tranzacția:

  | # | Verificare | Verdict | Cod |
  |---|---|---|---|
  | 1 | schema există și e activă | `FAIL_INCOMPLETE` | `E_SCHEMA_NOT_FOUND` |
  | 1b | pentru schemă globală: aplicația e permisă acum pentru tipul de fapt (și tipul e încă înregistrat) | `FAIL_INCOMPLETE` | `E_FACT_TYPE_NOT_ALLOWED` |
  | 2 | numărul de atestări ≥ `minAttestations` | `FAIL_INCOMPLETE` | `E_INSUFFICIENT_ATTESTATIONS` |
  | 3a | semnătura (care numește apelantul drept consumator) corespunde lui `attestor`; o semnătură malformată e eșec, nu revert | `FAIL_SIG` | `E_SIG_INVALID` |
  | 3b | atestatorul e admis în aplicație | `FAIL_SIG` | `E_ATTESTOR_UNKNOWN` |
  | 3b2 | pentru schemă globală: cheia e aprobată de rețea pentru tip | `FAIL_SIG` | `E_ATTESTOR_NOT_NETWORK_APPROVED` |
  | 3c | atestatorul e ACTIVE în aplicație și nesuspendat în rețea | `FAIL_REVOKED` | `E_ATTESTOR_NOT_ACTIVE` |
  | 3d | deține rolul în care a semnat | `FAIL_SIG` | `E_ROLE_NOT_ASSIGNED` |
  | 3e | `issuedAt` ≤ acum | `FAIL_STALE` | `E_NOT_YET_VALID` |
  | 3f | acum ≤ `expiresAt` | `FAIL_STALE` | `E_EXPIRED_ATTESTATION` |
  | 3g | acum ≤ `issuedAt + maxAgeSeconds` | `FAIL_STALE` | `E_STALE_ATTESTATION` |
  | 3g2 | `issuedAt` ≥ începutul perioadei active (admitere, ultima ridicare a suspendării de rețea și, la tip partajat, ultima aprobare) | `FAIL_STALE` | `E_SIGNED_WHILE_INACTIVE` |
  | 3h | atestatorul nu a mai apărut în afirmație | `FAIL_CONFLICT` | `E_DUPLICATE_ATTESTOR` |
  | 3i | organizația nu a mai apărut în afirmație | `FAIL_CONFLICT` | `E_SAME_ORG_DUPLICATE` |
  | 4 | fiecare rol cerut e acoperit de o atestare | `FAIL_INCOMPLETE` | `E_QUORUM_MISSING` |
  | 5 | (aplicație, subiect) nu are înregistrare VALID | `FAIL_DUPLICATE` | `E_SUBJECT_ALREADY_VERIFIED` |
  | 6 | cheia de unicitate e liberă în ledger | `FAIL_DUPLICATE` | `E_FACT_ALREADY_CLAIMED` |

  Verificările 3a–3i se aplică complet unei atestări înainte de următoarea, în ordinea din listă.

  La PASS: 7. crește `recordCount` și calculează `recordId = keccak256(abi.encode(chainId, adresa porții, appId, subject, recordCount))`; 8. salvează lista (atestator, rol); 9. salvează înregistrarea ca VALID, cu `consumer` = apelantul și `verifiedAt` = ora blocului; 10. o face înregistrarea curentă a subiectului; 11. apelează `ledger.claim` (revendică cheia); 12. apelează `registry.recordPasses` (crește `passCount` pentru fiecare atestator); 13. întoarce `(PASS, recordId, key, "PASS")`.
- **Cheia de unicitate:** `keccak256(abi.encode(scope, factType, purpose, factHash))`, unde `scope` = zero pentru o schemă globală și `appId` altfel. Cel care trimite nu o poate alege.
- **Când refuză (erori):** doar `GatePaused`, `NotConsumer`, `TooManyAttestations` (și, teoretic, `AlreadyClaimed` din ledger dacă cheia ar fi luată între verificarea 6 și revendicare, ceea ce în aceeași tranzacție nu se întâmplă). Orice altă problemă e un verdict FAIL, nu o eroare.
- **Ce evenimente emite:** `ClaimPassed(appId, subject, recordId, schemaId, povHash, uniquenessKey, consumer)` la PASS; `ClaimFailed(appId, subject, schemaId, outcome, reason)` la FAIL; plus `FactClaimed` din ledger.
- **De reținut:**
  - Un FAIL nu lasă altă urmă decât, eventual, `failCount` al atestatorului și nota că acel digest a fost numărat. Eșecul se numără doar la verificările 3c–3g2 (semnătura era bună, cheia admisă, deci vina e a ei) și o singură dată pe atestare: retrimiterea aceleiași atestări eșuate nu mai numără nimic.
  - Pe ramura FAIL de la verificarea 1, cheia întoarsă e zero; la celelalte e cheia calculată.
  - Atestările suplimentare, cu roluri necerute de schemă, sunt permise, dacă atestatorul deține rolul.
  - O înregistrare revocată permite subiectului o înregistrare nouă, dar doar cu alt fapt (cheia veche rămâne folosită).

#### `revoke(recordId, reason)`
- **Cine o poate apela:** proprietarul aplicației înregistrării sau administratorul de rețea; funcționează și în pauză.
- **Ce face, pas cu pas:** 1. înregistrarea trebuie să existe; 2. verifică apelantul; 3. trebuie să fie VALID; 4. o marchează REVOKED; 5. pentru fiecare atestator al ei apelează `registry.recordReversal`.
- **Când refuză:** inexistentă → `RecordNotFound`; apelant neautorizat → `NotAuthorizedToRevoke`; deja revocată → `RecordNotValid`.
- **Ce evenimente emite:** `RecordRevoked(recordId, appId, subject, reason, by)`.
- **De reținut:** nu eliberează cheia, nu schimbă `recordHash` sau lista de atestatori, nu anulează nimic într-o aplicație (USDvf eliberat rămâne eliberat, ETT-ul rămâne), nu suspendă atestatori și nu ajunge singură pe Ethereum (trebuie exportată). O înregistrare revocată nu poate fi reactivată.

#### `pause()`
- **Cine o poate apela:** gardianul din registru sau administratorul de rețea.
- **Ce face:** oprește `verify` pentru toate aplicațiile.
- **Când refuză:** alt apelant → `NotAuthorizedToPause`; deja în pauză → `EnforcedPause` (OpenZeppelin).
- **Ce evenimente emite:** `Paused(account)`.

#### `unpause()`
- **Cine o poate apela:** doar administratorul de rețea.
- **Ce face:** reia `verify`.
- **Când refuză:** alt apelant → `NotNetworkAdmin`; nu e în pauză → `ExpectedPause`.
- **Ce evenimente emite:** `Unpaused(account)`.

### Funcții de citire
| Funcție | Ce întoarce |
|---|---|
| `registry()` / `ledger()` | Registrul / ledger-ul (imuabile). |
| `recordCount()` | Numărul de PASS-uri de la instalare. |
| `paused()` | Dacă poarta e în pauză. |
| `getRecord(recordId)` | Înregistrarea completă cu `attestorsHash` calculat; goală (status NONE) dacă nu există. |
| `getRecordAttestors(recordId)` | Atestatorii și rolurile lor, în ordinea trimiterii; liste goale dacă nu există. |
| `attestorsHashOf(attestors, roles)` | `keccak256(abi.encode(attestors, roles))` pentru orice două liste. |
| `isValid(recordId)` | Dacă înregistrarea e VALID. |
| `recordOf(appId, subject)` | Înregistrarea curentă a subiectului (VALID sau REVOKED); zero dacă nu există. |
| `uniquenessKeyFor(appId, schemaId, factHash)` | Cheia de unicitate; revine cu `SchemaNotFound` dacă schema nu există (funcționează și pentru o schemă dezactivată). |
| `attestationDigest(claim, role, consumer, issuedAt, expiresAt)` | Digest-ul EIP-712 pe care îl semnează atestatorul. |
| `recordHash(recordId)` | Angajamentul înregistrării pentru alte rețele: hash peste `RECORD_TYPEHASH`, versiune, chainId, adresa porții și toate câmpurile, fără status (care se schimbă la revocare); revine cu `RecordNotFound` dacă nu există. |
| `DOMAIN_SEPARATOR()` | Separatorul de domeniu EIP-712 (recalculat dacă chainId diferă). |
| `ATTESTATION_TYPEHASH()`, `RECORD_TYPEHASH()`, `RECORD_VERSION()`, `MAX_ATTESTATIONS()` | Constantele de mai sus. |
| `eip712Domain()` | Descrierea domeniului EIP-712 (ERC-5267, OpenZeppelin). |

### Evenimente
| Eveniment | Când apare |
|---|---|
| `ClaimPassed` | O afirmație a trecut; înregistrare scrisă. |
| `ClaimFailed` | O afirmație a eșuat (cu verdict și cod). |
| `RecordRevoked` | O înregistrare a fost revocată. |
| `Paused` / `Unpaused` | Pauză pusă / scoasă. |

### Limite și lucruri de știut
- **PASS nu înseamnă „adevărat".** Înseamnă că atestatorii ceruți au semnat. Atestatori care se înțeleg între ei pot produce un PASS fals, limitat de roluri, regula unei organizații, one-claim și prospețime.
- **Poarta știe când spune o atestare că a fost semnată, nu când a fost semnată.** În interiorul unei aplicații riscul e închis (cheile suspendate nu revin). La nivel de rețea rămân cele două resturi descrise la `setNetworkSuspended` și `setFactTypeAttestor`.
- **În pauză:** `verify` revine pentru toate aplicațiile (deci și apelurile aplicațiilor, de exemplu `TradeSettlement.settle`, revin); `revoke` și toate citirile funcționează.
- **Neschimbabile:** registrul, ledger-ul, formatul înregistrării (versiunea 1), domeniul EIP-712. O poartă nouă înseamnă și exportator și oglindă noi.
- Revocarea parcurge până la 16 atestatori, câte un apel la registru fiecare.

---

## PoVExporter
**Fișier:** `src/export/PoVExporter.sol` (interfață: `src/interfaces/IPoVExporter.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Trimite înregistrările PoV, statusul lor (de exemplu o revocare) și lista atestatorilor de pe EDMA L2 către `PoVMirror` pe Ethereum, prin mesageria nativă a rollup-ului (`L2CrossDomainMessenger`). Oricine îl poate apela și plătește gazul pe L2. Nu poate trimite nimic ce poarta nu conține. Decizia D-20.

**Cum se leagă de restul.** Citește din `PoVGate` (`getRecord`, `recordHash`, `getRecordAttestors`, `RECORD_VERSION`, `registry().networkAdmin()`) și apelează `L2CrossDomainMessenger.sendMessage` (predeploy `0x4200…0007`), cu ținta `PoVMirror`. Poarta nu-l apelează: revocările nu pleacă singure. Un „keeper" (script off-chain, `script/keeper/`) sau oricine altcineva trebuie să le trimită.

**Roluri și cine le deține.**
| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| Administratorul de rețea al registrului porții (citit la momentul apelului) | Fixează oglinda o singură dată | După aceea, nimic |
| Oricine | Exportă orice înregistrare existentă, status sau listă de atestatori | Nu poate trimite date care nu sunt în poartă, nu poate alege ținta |

**Ce ține minte (stare).** Poarta și mesageria (imuabile), adresa oglinzii, iar pentru fiecare înregistrare: câte mesaje cu status s-au trimis (= ultimul nonce) și statusul din ultimul mesaj.

**Constante (dimensionate pentru furca Amsterdam a Ethereum, decizia D-27; regula: prag ≥ 1,5 × cel mai rău caz măsurat):**
| Nume | Valoare | Ce înseamnă |
|---|---|---|
| `MIN_RECORD_GAS_LIMIT` | 2.200.000 | Minimul de gaz pe L1 pentru `receiveRecord` (măsurat 1.443.929). |
| `MIN_STATUS_GAS_LIMIT` | 250.000 | Minimul pentru `receiveStatus` (măsurat 117.146 când statusul sosește înaintea înregistrării). |
| `ATTESTORS_BASE_GAS_LIMIT` | 200.000 | Partea fixă a minimului pentru `receiveAttestors`. |
| `ATTESTOR_GAS_LIMIT` | 335.000 | Partea per atestator. |
| `MIN_ATTESTORS_GAS_LIMIT` | 5.560.000 | Minimul pentru 16 atestatori (200.000 + 16 × 335.000); ajunge pentru orice înregistrare. |
| `MAX_GAS_LIMIT` | 10.000.000 | Plafon: un mesaj cu mai mult gaz n-ar putea fi finalizat într-o singură tranzacție L1. |

### Funcții care schimbă starea

#### `constructor(gate_, messenger_)`
- **Când refuză:** oricare zero → `ZeroAddress`.

#### `setMirror(mirror_)`
- **Cine o poate apela:** administratorul de rețea al registrului porții, o singură dată.
- **Ce face:** fixează oglinda de pe L1. Până atunci orice export revine.
- **Când refuză:** alt apelant → `NotNetworkAdmin`; deja setată → `MirrorAlreadySet`; zero → `ZeroAddress`.
- **Ce evenimente emite:** `MirrorSet`.
- **De reținut:** nimic pe L2 nu poate verifica adresa; o adresă greșită nu se poate corecta (se instalează exportator și oglindă noi).

#### `exportRecord(recordId, minGasLimit)`
- **Cine o poate apela:** oricine.
- **Ce face, pas cu pas:** 1. oglinda trebuie setată; 2. `minGasLimit` între 2.200.000 și 10.000.000; 3. citește înregistrarea (trebuie să existe; VALID sau REVOKED) și `recordHash`; 4. crește nonce-ul înregistrării și notează statusul trimis; 5. emite evenimentul; 6. trimite `receiveRecord(record, RECORD_VERSION, recordHash, nonce)`.
- **Când refuză:** `MirrorNotSet`; `GasLimitTooLow(given, min)`; `GasLimitTooHigh(given, max)`; `RecordNotFound`.
- **Ce evenimente emite:** `RecordExported(recordId, recordHash, status, nonce, sender)` (plus evenimentele mesageriei).
- **De reținut:** se poate repeta oricând; fiecare apel e un mesaj nou cu nonce următor. Întoarce nonce-ul.

#### `exportStatus(recordId, minGasLimit)`
- **Cine o poate apela:** oricine, de oricâte ori.
- **Ce face:** 1. oglinda setată; 2. gaz între 250.000 și 10.000.000; 3. înregistrarea trebuie să fi fost exportată anterior; 4. citește statusul curent din poartă; 5. crește nonce-ul; 6. trimite `receiveStatus(recordId, status, nonce)`.
- **Când refuză:** `MirrorNotSet`; `GasLimitTooLow`; `GasLimitTooHigh`; `RecordNotExported`.
- **Ce evenimente emite:** `StatusExported(recordId, status, nonce, sender)`.
- **De reținut:** calea ieftină pentru a duce o revocare pe L1. Nu cere ca statusul să se fi schimbat (vezi `isStatusStale`).

#### `exportAttestors(recordId, minGasLimit)`
- **Cine o poate apela:** oricine.
- **Ce face:** 1. oglinda setată; 2. înregistrarea exportată anterior; 3. citește lista din poartă; 4. gaz între 200.000 + 335.000 × n și 10.000.000; 5. trimite `receiveAttestors(recordId, attestors, roles)`.
- **Când refuză:** `MirrorNotSet`; `RecordNotExported`; `GasLimitTooLow`; `GasLimitTooHigh`.
- **Ce evenimente emite:** `AttestorsExported(recordId, attestorsHash, count, sender)`.
- **De reținut:** opțional (înregistrarea se angajează deja la listă prin `attestorsHash`); nu are nonce și nu intră în `exportCount`. Dacă ajunge pe L1 înaintea înregistrării, eșuează acolo și poate fi reluat.

### Funcții de citire
| Funcție | Ce întoarce |
|---|---|
| `exportCount(recordId)` | Câte mesaje cu înregistrare/status s-au trimis (= ultimul nonce); mesaje trimise, nu executate pe L1. |
| `lastExportedStatus(recordId)` | Statusul din ultimul mesaj (NONE dacă nu s-a exportat). |
| `isStatusStale(recordId)` | Adevărat dacă înregistrarea a fost exportată și statusul curent din poartă diferă de ultimul trimis (adică o revocare netrimisă). |
| `minAttestorsGasLimit(recordId)` | Minimul de gaz acceptat acum de `exportAttestors` pentru acea înregistrare. |
| `mirror()` | Oglinda (zero până la `setMirror`). |
| `GATE()` / `MESSENGER()` | Poarta / mesageria L2. |
| Constantele de gaz | Valorile din tabelul de mai sus. |

### Evenimente
| Eveniment | Când apare |
|---|---|
| `MirrorSet` | Oglinda fixată. |
| `RecordExported` | O înregistrare trimisă spre L1. |
| `StatusExported` | Un status trimis spre L1. |
| `AttestorsExported` | O listă de atestatori trimisă spre L1. |

### Limite și lucruri de știut
- Fără pauză, fără proprietar. Singurul lucru privilegiat e `setMirror`, o dată.
- Trimiterea e doar primul pas: mesajul trebuie apoi dovedit și finalizat pe L1 (două tranzacții pe care le poate face oricine). Pe o rețea publică, conform specificației, durează 7 zile.
- Nimic nu trimite automat revocările. Un keeper urmărește `RecordRevoked` și apelează `exportStatus` unde `isStatusStale` e adevărat; cine îl operează și cine plătește gazul L1 e o întrebare deschisă (O-20).
- Dacă o furcă viitoare a Ethereum scumpește din nou starea, pragurile de gaz trebuie remăsurate; ele sunt constante, deci ar cere un exportator nou.

---

## PoVMirror
**Fișier:** `src/export/PoVMirror.sol` (interfață: `src/interfaces/IPoVMirror.sol`) · **Lanț:** L1 (Ethereum) · **Upgradabil:** nu

**La ce folosește.** Ține pe Ethereum o copie a fiecărei înregistrări PoV exportate de pe EDMA L2, cu ultimul status cunoscut, astfel încât orice contract de pe Ethereum să le poată citi (de exemplu un escrow care plătește când o livrare e confirmată). Nu are proprietar, nici administrator; starea ei depinde doar de mesajele exportatorului care au fost livrate. Nu reverifică semnăturile: copiază verdictul porții.

**Cum se leagă de restul.** Primește apeluri doar de la `L1CrossDomainMessenger` (proxy-ul rollup-ului), și doar când acesta transmite un mesaj al cărui expeditor pe L2 este `PoVExporter`. Citită de contracte L1 (de exemplu `PoVGatedEscrowExample`). Nu apelează nimic altceva decât `xDomainMessageSender()` pe mesagerie.

**Roluri și cine le deține.**
| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| Mesageria L1 care transmite un mesaj al exportatorului | Scrie înregistrări, statusuri, liste de atestatori | Nu poate scrie câmpuri care nu corespund `recordHash`; nu poate readuce la VALID o înregistrare revocată |
| Oricine | Citește | Nu poate scrie |

**Ce ține minte (stare).**
- configurația imuabilă: mesageria L1, exportatorul, chainId-ul L2, adresa porții L2;
- pentru fiecare înregistrare: câmpurile (scrise o dată), `recordHash`, versiunea; momentul primirii pe L1, cel mai mare nonce văzut, statusul livrat; lista de atestatori (dacă a sosit);
- pentru fiecare cheie de unicitate: înregistrarea care o deține (one-claim și pe L1);
- pentru fiecare (aplicație, subiect): un rezumat al „grupului de vârf" (înregistrările cu cel mai mare `verifiedAt`), din care rezultă `recordOf` și regula de siguranță.

**Constante și imuabile:** `RECORD_TYPEHASH` (identic cu cel al porții), `RECORD_VERSION` = 1, `MAX_ATTESTATIONS` = 16, `MESSENGER`, `EXPORTER`, `L2_CHAIN_ID`, `L2_GATE`.

### Funcții care schimbă starea

#### `constructor(messenger_, exporter_, l2ChainId_, l2Gate_)`
- **Când refuză:** o adresă zero → `ZeroAddress`; chainId zero → `ZeroChainId`.
- **De reținut:** toate patru sunt imuabile; o valoare greșită înseamnă oglindă nouă. `messenger_` trebuie să fie proxy-ul `L1CrossDomainMessenger`.

#### `receiveRecord(record, version, recordHash, nonce)`
- **Cine o poate apela:** mesageria L1, transmițând un mesaj al exportatorului.
- **Ce face, pas cu pas:** 1. autentificare; 2. status ≠ NONE și nonce ≥ 1; 3. versiunea = 1; 4. recalculează `recordHash` cu propriile `L2_CHAIN_ID` și `L2_GATE` și îl compară cu cel primit; 5a. dacă înregistrarea e deja cunoscută: câmpurile trebuie să fie identice, apoi aplică regula de status și se oprește; 5b. la prima primire: revendică cheia de unicitate pe L1, salvează câmpurile, aplică statusul (inclusiv unul sosit anterior), notează momentul primirii, adaugă înregistrarea la subiectul ei.
- **Regula de status:** VALID se aplică doar dacă nonce-ul e mai mare decât orice nonce văzut; REVOKED se aplică oricând sosește și nu se mai anulează.
- **Când refuză:** `NotMessenger(caller)`; `NotExporter(xDomainSender)`; `InvalidStatus`; `InvalidNonce`; `UnsupportedRecordVersion`; `RecordHashMismatch`; `RecordFieldsMismatch`; `UniquenessKeyConflict` (cheia deținută de altă înregistrare).
- **Ce evenimente emite:** `RecordMirrored` (o dată pe înregistrare), `StatusMirrored` (la schimbare de status), `StaleStatusIgnored` (mesaj cu nonce vechi).

#### `receiveStatus(recordId, status, nonce)`
- **Cine o poate apela:** mesageria L1, cu mesaj al exportatorului.
- **Ce face:** 1. autentificare; 2. status și nonce valide; 3. aplică regula de status. Dacă înregistrarea încă nu a sosit, statusul e memorat și se aplică la sosirea ei.
- **Când refuză:** `NotMessenger`, `NotExporter`, `InvalidStatus`, `InvalidNonce`.
- **Ce evenimente emite:** `StatusMirrored` sau `StaleStatusIgnored`.

#### `receiveAttestors(recordId, attestors[], roles[])`
- **Cine o poate apela:** mesageria L1, cu mesaj al exportatorului.
- **Ce face:** 1. autentificare; 2. înregistrarea trebuie să fie deja cunoscută; 3. lista are 1–16 elemente și tot atâtea roluri; 4. hash-ul listei = `attestorsHash` al înregistrării; 5. o salvează dacă nu există deja (un mesaj repetat nu schimbă nimic).
- **Când refuză:** `NotMessenger`, `NotExporter`, `RecordNotMirrored` (mesajul poate fi reluat ulterior), `InvalidAttestorList`, `AttestorsHashMismatch`.
- **Ce evenimente emite:** `AttestorsMirrored` (o dată).

### Funcții de citire
| Funcție | Ce întoarce |
|---|---|
| `getRecord(recordId)` | Înregistrarea cu statusul raportat de `statusOf`; totul zero dacă nu e cunoscută. |
| `statusOf(recordId)` | NONE dacă nu e cunoscută; altfel VALID sau REVOKED, aplicând și regulile „înlocuită" și „ambiguă" (mai jos). |
| `isValid(recordId)` | Adevărat doar dacă `statusOf` e VALID. |
| `storedStatusOf(recordId)` | Statusul exact cum l-au lăsat mesajele, fără reguli suplimentare (pentru indexatori și keeper). |
| `isSuperseded(recordId)` | Adevărat dacă subiectul are în oglindă o înregistrare cu `verifiedAt` mai mare. |
| `isKnown(recordId)` | Dacă câmpurile au sosit. |
| `recordHashOf(recordId)` | `recordHash` al porții (identitatea înregistrării între rețele); zero dacă nu e cunoscută. |
| `attestorsHashOf(recordId)` | Angajamentul la lista de atestatori. |
| `getRecordAttestors(recordId)` / `attestorsKnown(recordId)` | Lista (goală până sosește) / dacă a sosit. |
| `recordVersionOf(recordId)` | Versiunea formatului (zero dacă nu e cunoscută). |
| `recordOf(appId, subject)` | Înregistrarea pe care oglinda o consideră curentă pentru subiect (vezi regula); poate fi REVOKED. |
| `claimedBy(uniquenessKey)` | Înregistrarea oglindită care deține cheia; zero înseamnă „neexportată încă", nu „liberă". |
| `receivedAt(recordId)` | Ora L1 a primei primiri a câmpurilor. |
| `lastNonce(recordId)` | Cel mai mare nonce primit (poate fi nenul înainte ca înregistrarea să fie cunoscută). |
| `MESSENGER()`, `EXPORTER()`, `L2_CHAIN_ID()`, `L2_GATE()`, `RECORD_TYPEHASH()`, `RECORD_VERSION()`, `MAX_ATTESTATIONS()` | Configurația. |

**Regulile de status raportat.**
- *Înregistrare înlocuită.* Pe L2 un subiect primește o înregistrare nouă doar după ce precedenta a fost revocată. Deci dacă oglinda are pentru același subiect o înregistrare cu `verifiedAt` mai mare, cea veche e raportată REVOKED chiar dacă mesajul ei de revocare n-a sosit.
- *Grup ambiguu (siguranță întâi).* Dacă printre înregistrările subiectului cu cel mai mare `verifiedAt` (verificate în același bloc L2) sunt mai multe stocate ca VALID, toate sunt raportate REVOKED până sosesc revocările lipsă; atunci singura rămasă redevine VALID. Este singurul caz în care o înregistrare raportată REVOKED poate reveni la VALID.

**Regula `recordOf`.** 1. ia înregistrările subiectului cu cel mai mare `verifiedAt`; 2. dacă exact una e VALID, o întoarce; 3. altfel întoarce pe cea cu id-ul numeric cel mai mic. Limită acceptată: dacă două înregistrări ale aceluiași subiect sunt verificate și revocate în același bloc L2, oglinda poate numi pe cea mai veche (ambele sunt REVOKED).

### Evenimente
| Eveniment | Când apare |
|---|---|
| `RecordMirrored` | Câmpurile unei înregistrări au fost salvate (o dată). |
| `StatusMirrored` | Statusul livrat s-a schimbat (prima dată din NONE). |
| `AttestorsMirrored` | Lista de atestatori salvată (o dată). |
| `StaleStatusIgnored` | Un mesaj autentic cu status mai vechi sau egal a fost ignorat. |

Schimbările produse de regulile „înlocuită" și „ambiguă" nu emit evenimente; un indexator trebuie să le aplice singur.

### Limite și lucruri de știut
- **Întârziere.** Oglinda e mereu în urma L2. O înregistrare revocată pe L2 rămâne VALID pe L1 până când cineva exportă revocarea și mesajul e finalizat (7 zile pe o rețea publică, conform specificației), sau până sosește o înregistrare mai nouă a subiectului.
- **Pauza rollup-ului.** Cât timp contractele L1 ale rollup-ului sunt în pauză, niciun mesaj nu ajunge, nici revocările. Oglinda nu dă niciun semn. Un consumator care plătește pe VALID ar trebui să verifice și `paused()` pe adresa `MESSENGER()`.
- **Încredere.** Consumatorul L1 se bazează pe Ethereum, pe sistemul de dovezi al rollup-ului (în faza 1 a testnet-ului: cheia de propunere EDMA și un gardian) și pe regulile porții de pe L2. Nu se bazează pe nicio cheie EDMA pentru export.
- **Ordinea mesajelor nu contează.** Tot ce întorc citirile depinde doar de ce mesaje au fost livrate, nu de ordine sau repetări; excepție `receivedAt`.
- Statusul atestatorilor (suspendări, revocări) nu e oglindit; oglinda arată cine a semnat, nu dacă mai e de încredere.
- Oglinda e legată pentru totdeauna de un singur chainId L2 și o singură poartă.

---

## PoVGatedEscrowExample
**Fișier:** `src/export/examples/PoVGatedEscrowExample.sol` · **Lanț:** L1 (Ethereum) · **Upgradabil:** nu

**La ce folosește.** Exemplu didactic, **nu pentru producție**, neauditat. Arată unei terțe părți cum să folosească `PoVMirror`: un escrow pe Ethereum ține un token ERC-20 pentru un anumit (aplicație, subiect) și îl plătește beneficiarului doar dacă oglinda raportează o înregistrare VALID exact pentru acea aplicație, acel subiect și schema așteptată. Ideea de copiat este tiparul din `release`, nu contractul.

**Cum se leagă de restul.** Citește din `PoVMirror` (`getRecord`, `recordOf`, `receivedAt`, `recordHashOf`, `MESSENGER`), citește `paused()` pe mesageria L1 a rollup-ului și mută tokenul ERC-20 cu SafeERC20.

**O singură regulă la termen.** Înainte de `refundAfter` doar `release` poate plăti (beneficiarului); de la `refundAfter` încolo doar `refund` poate plăti (depozitarului), iar `release` refuză chiar și o înregistrare VALID. Cele două nu se pot întrece la limită, iar riscul unei plăți pe un VALID învechit nu crește cu timpul. Depozitarul trebuie să aleagă `refundAfter` cu o marjă pentru drumul mesajelor L2→L1 și pentru o eventuală pauză a rollup-ului.

**Roluri și cine le deține.**
| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| Oricine | Alimentează escrow-ul; cere plata cu un `recordId`, înainte de `refundAfter` | Nu poate alege beneficiarul sau suma; nu poate cere plata după termen |
| `depositor` | Retrage soldul de la `refundAfter` încolo | Nu poate retrage înainte |
| `beneficiary` | Primește plata | — |

**Ce ține minte (stare).** Toate setările sunt imuabile: oglinda, tokenul, `appId`, `subject`, `expectedSchemaId`, `beneficiary`, `depositor`, `refundAfter`, `releaseDelay`. Variabil: `recordUsed[recordId]` (o înregistrare plătește o singură dată).

### Funcții care schimbă starea

#### `constructor(mirror_, token_, appId_, subject_, expectedSchemaId_, beneficiary_, depositor_, refundAfter_, releaseDelay_)`
- **Când refuză:** oglindă, token, beneficiar sau depozitar zero → `ZeroAddress`.
- **De reținut:** `releaseDelay_` ar trebui să fie mai lung decât timpul în care o revocare ajunge de pe L2 pe L1; zero dezactivează așteptarea.

#### `fund(amount)`
- **Cine o poate apela:** oricine (după `approve`).
- **Ce face:** transferă tokenii în escrow.
- **Când refuză:** erorile tokenului / SafeERC20.
- **Ce evenimente emite:** `EscrowFunded(from, amount)`.

#### `release(recordId)`
- **Cine o poate apela:** oricine; înregistrarea decide.
- **Ce face, pas cu pas:**
  1. refuză de la `refundAfter` încolo (după termen plătește doar `refund`);
  2. refuză cât timp mesageria L1 a rollup-ului (`mirror.MESSENGER()`) e în pauză: atunci nicio revocare nu poate ajunge în oglindă (protecția 3);
  3. citește înregistrarea din oglindă (nu crede câmpuri de la apelant) și cere să fie cunoscută și VALID;
  4. aplicația, subiectul și schema trebuie să fie cele așteptate;
  5. trebuie să fie înregistrarea curentă a subiectului (`recordOf`);
  6. nu a mai plătit aici (protecția 1);
  7. au trecut `releaseDelay` secunde de la sosirea pe L1 (protecția 2);
  8. soldul e nenul;
  9. marchează înregistrarea folosită, emite evenimentul, transferă tot soldul beneficiarului.
- **Când refuză:** `EscrowReleaseClosed(refundAfter)`; `EscrowMessengerPaused(messenger)`; `EscrowRecordUnknown`; `EscrowRecordNotValid(recordId, status)`; `WrongApplication`; `WrongSubject`; `WrongSchema`; `EscrowRecordNotCurrent(recordId, current)`; `EscrowRecordAlreadyUsed`; `EscrowReleaseDelayNotOver(recordId, releasableAt)`; `NothingToRelease`.
- **Ce evenimente emite:** `EscrowReleased(recordId, recordHash, beneficiary, amount)`.
- **De reținut:** risc rezidual: o revocare făcută pe L2 prea târziu ca să ajungă în fereastra de așteptare, sau netrimisă de nimeni, nu oprește plata. Verificarea pauzei acoperă doar pauza în curs: o revocare întârziată de o pauză deja încheiată poate fi încă pe drum.

#### `refund()`
- **Cine o poate apela:** `depositor`.
- **Ce face:** de la `refundAfter` încolo, îi transferă tot soldul.
- **Când refuză:** alt apelant → `NotDepositor`; prea devreme → `RefundNotOpen(refundAfter)`; sold zero → `NothingToRefund`.
- **Ce evenimente emite:** `EscrowRefunded(depositor, amount)`.
- **De reținut:** de la `refundAfter` `release` este închisă, deci cele două nu se pot întrece. `refund` nu citește oglinda și nici mesageria: o pauză a rollup-ului nu o oprește.

### Funcții de citire
| Funcție | Ce întoarce |
|---|---|
| `mirror()`, `token()`, `appId()`, `subject()`, `expectedSchemaId()`, `beneficiary()`, `depositor()` | Setările imuabile. |
| `refundAfter()` | Momentul L1 de la care depozitarul poate retrage și de la care `release` este închisă. |
| `releaseDelay()` | Secundele de așteptare după sosirea înregistrării pe L1. |
| `recordUsed(recordId)` | Dacă înregistrarea a plătit deja aici. |

### Evenimente
| Eveniment | Când apare |
|---|---|
| `EscrowFunded` | Escrow alimentat. |
| `EscrowReleased` | Plată către beneficiar. |
| `EscrowRefunded` | Retragere de către depozitar. |

### Limite și lucruri de știut
- Fără comisioane, fără plăți parțiale, fără suport pentru tokeni cu rebase sau cu taxă la transfer.
- O înregistrare dovedește un singur eveniment: fondurile adăugate după o plată nu mai pot fi eliberate cu aceeași înregistrare; rămân pentru o înregistrare nouă a subiectului sau pentru `refund`.
- Prefixul `Escrow` din numele evenimentelor și erorilor evită confuzia cu `Released` / `RecordNotValid` din alte contracte EDMA.

---

## Fluxuri de la un capăt la altul

### Flux 1 · Punerea în funcțiune a unei aplicații
1. Se instalează `PoVRegistry(networkAdmin)`, apoi `OneClaimLedger`, apoi `PoVGate(registry, ledger)`.
2. Instalatorul ledger-ului: `OneClaimLedger.setGate(gate)`. Administratorul de rețea: `PoVRegistry.setGate(gate)` și `setGuardian(guardian)`.
3. Administratorul de rețea: `registerApplication(appId, owner, name)`.
4. (Doar pentru fapte partajate) administratorul de rețea: `registerFactType`, `setFactTypeApplication(factType, appId, true)`, `registerFactPurpose(factType, purpose)` și `setFactTypeAttestor` pentru fiecare cheie.
5. Proprietarul aplicației: `setConsumer(appId, consumerContract, true)`, `setSchema(appId, schemaId, schema)`, `admitAttestor(appId, key, orgId, roles)` pentru fiecare atestator.
6. Predarea către multisig: `transferNetworkAdmin(safe)` urmat de `acceptNetworkAdmin()` din Safe; la fel `transferApplication` / `acceptApplication`.

### Flux 2 · O afirmație verificată și folosită în aceeași tranzacție
1. Off-chain, fiecare atestator calculează `PoVGate.attestationDigest(claim, role, consumer, issuedAt, expiresAt)` și semnează.
2. Oricine apelează contractul consumator (de exemplu `TradeSettlement.settle`), care construiește afirmația și apelează `PoVGate.verify(claim, attestations)`.
3. Poarta: `registry.claimContext(...)`, apoi pentru fiecare atestare `registry.attestorContext(...)`, verificările 1–6, `ledger.isClaimed(key)`.
4. La PASS: poarta salvează înregistrarea, apoi `ledger.claim(key, recordId, appId)`, `registry.recordPasses(appId, attestors)`, eveniment `ClaimPassed`; consumatorul primește `recordId` și acționează (de exemplu eliberează o tranșă).
5. La FAIL: eveniment `ClaimFailed`, eventual `registry.recordFail` (o dată pe atestare); consumatorul primește verdictul și nu face nimic.

### Flux 3 · Export pe Ethereum și consum de un escrow
1. Pe L2, oricine: `PoVExporter.exportRecord(recordId, 2_200_000)` (opțional și `exportAttestors(recordId, minAttestorsGasLimit(recordId))`).
2. Mesajul e dovedit și finalizat pe L1 (relayer-ul `script/relay/relay.js` sau oricine); `L1CrossDomainMessenger` apelează `PoVMirror.receiveRecord(...)`, care verifică `recordHash` și salvează înregistrarea.
3. După `releaseDelay` de la `mirror.receivedAt(recordId)` și înainte de `refundAfter`, oricine apelează `PoVGatedEscrowExample.release(recordId)`; escrow-ul verifică pauza mesageriei L1, `getRecord`, `recordOf`, `recordUsed` și plătește beneficiarul.

### Flux 4 · Revocare și propagarea ei pe L1
1. Pe L2, proprietarul aplicației sau administratorul de rețea: `PoVGate.revoke(recordId, reason)` → status REVOKED, `registry.recordReversal` pentru fiecare atestator, eveniment `RecordRevoked`. Cheia de unicitate rămâne folosită.
2. Keeper-ul (sau oricine) vede evenimentul, verifică `PoVExporter.isStatusStale(recordId)` și apelează `exportStatus(recordId, 250_000)`.
3. După dovedire și finalizare, `PoVMirror.receiveStatus(recordId, REVOKED, nonce)` aplică revocarea definitiv; `isValid` devine fals și escrow-ul refuză cu `EscrowRecordNotValid`.
4. Dacă între timp aplicația a obținut pentru același subiect o înregistrare nouă (cu alt fapt) și aceasta a fost exportată, oglinda raportează vechea înregistrare REVOKED chiar înainte de sosirea mesajului de revocare (`isSuperseded`).


---

# Partea 2 · Bani: USDvf, decontare, taxe, EDM și punți

Această parte descrie contractele prin care trec banii în EDMA L2.

**Cum circulă banii, pe scurt.**

1. **Finanțare.** Cumpărătorul plătește EDMA în afara lanțului. Operatorul EDMA înregistrează plata (`TradeSettlement.fundOrder`). Atunci se emit („mint") USDvf (USD Verified, stablecoin-ul de decontare, 6 zecimale) direct în portofelul furnizorului, dar **blocați**: câte un „lock" pentru fiecare etapă (milestone) a comenzii. Furnizorul vede banii, dar nu îi poate muta.
2. **Eliberare pe dovadă.** Când o etapă e dovedită prin PoV (Proof of Verification: atestatori semnează că evenimentul s-a întâmplat), oricine poate apela `TradeSettlement.settle`. Contractul cere poarta PoV (`PoVGate`) să verifice dovada. Dacă răspunsul e PASS, suma acelei etape devine liberă în portofelul furnizorului, minus taxa de protocol.
3. **Taxa.** Taxa (implicit 0,50% din tranșă, cu plafoane) se calculează cu `FeeRouter` și se plătește în USDvf. Jumătate merge la trezorerie, jumătate la `BurnReserve`.
4. **Răscumpărare și ardere EDM.** Periodic, un operator scoate USDvf din `BurnReserve`, cumpără EDM pe piață (în afara lanțului), aduce EDM pe L2 și îl distruge prin `BurnReserve.closeBuyback`. Contractul înregistrează câți USDvf a acoperit arderea. Se oprește după 400 de milioane EDM arse.
5. **Anulare și răscumpărare USDvf.** O etapă neplătită poate fi anulată: USDvf blocați se ard, iar rambursarea către cumpărător se face în afara lanțului. Un deținător de USDvf liberi îi poate răscumpăra 1:1 de la EDMA: tokenii intră în escrow, iar după plata în afara lanțului sunt arși.
6. **Punți spre Ethereum.** După deschiderea transferurilor (vezi „Circuitul închis" mai jos), USDvf liberi pot trece pe Ethereum prin puntea standard OP Stack (`L2StandardBridge` / `L1StandardBridge`). Pe Ethereum ei există ca `L1EDSD`. **La lansare USDvf nu pot trece pe Ethereum, iar `L1EDSD` nu se instalează.** EDM este nativ pe Ethereum și există pe L2 ca `L2EDM`. Numărul de EDM arși pe L2 este raportat pe Ethereum prin mesagerul rollup-ului (`L2CrossDomainMessenger` → `L1CrossDomainMessenger`) în contractul `L1EDMBurnLedger`.
7. **Comenzi de piață (marketplace).** O comandă de piață are sume explicite pe etape, în cenți întregi, o organizație a clientului, opțional o organizație arbitru, iar pe fiecare etapă o organizație independentă (sau niciuna, pentru o etapă de avans). Furnizorul principal poate aloca părți din tranșa unei etape unor subfurnizori; la decontare, același `release` plătește taxele, fiecare alocare acceptată (minus taxa de transfer) și lasă restul furnizorului principal. Detaliile sunt la `TradeSettlement`.

**Circuitul închis la lansare (decizia D-30, 2 decembrie 2026).** USDvf se păstrează, dar la lansare este **doar intern**: se creează și se folosește numai în tranzacțiile sistemului și nu se deschide către exterior până nu decide proprietarul. Motivul: niciun token în dolari transferabil nu e oferit publicului înainte de o autorizare juridică, iar suprafața de audit și de risc e mai mică. Concret, contractul `EDSD` se instalează **închis** (`transfersOpen() == false`): USDvf pot fi **primiți** doar de participanții admiși de administratorul principal (multisig-ul); expeditorul nu e verificat niciodată; ieșirea pentru oricine deține USDvf este răscumpărarea. Administratorul poate deschide transferurile o singură dată și definitiv (`openTransfers`). `TradeSettlement`, `FeeRouter` și `BurnReserve` nu s-au schimbat; ele întâlnesc regula prin erorile tokenului. Detaliile sunt la `EDSD`, iar efectele la fiecare contract.

**Ce rămâne în afara unui prim audit în modul închis.** `L1EDSD` (nu se instalează la lansare) și ramura USDvf a scripturilor de punte (`script/bridge/deploy-l1-edsd.js`, sursa `edsd-bridge` a relayer-ului, verificările de ofertă `L1EDSD`). Ramura EDM a punții (`L2EDM`, `L1EDMBurnLedger`) rămâne în perimetru. Ambele trebuie auditate înainte de `openTransfers()`.

**Convenții.** USDvf are 6 zecimale (1 USDvf = 1.000.000 unități de bază). EDM are 18 zecimale. „bps" = puncte de bază (100 bps = 1%). Toate contractele din această parte sunt **neupgradabile**: codul nu se mai poate schimba după instalare.

---

## Administrarea comună: `PermanentAdmin` (bază moștenită)
**Fișier:** `src/settlement/PermanentAdmin.sol` · **Lanț:** L2 și L1 · **Upgradabil:** nu (clasă de bază)

**La ce folosește.** Este baza de administrare a contractelor `EDSD`, `TradeSettlement`, `FeeRouter`, `BurnReserve` și `L1EDSD`. Pornește de la `AccessControlDefaultAdminRules` din OpenZeppelin 5.6.1 (un singur administrator principal, predat în doi pași cu întârziere) și adaugă două reguli: administratorul nu poate renunța la rol și nu îl poate preda adresei zero, iar întârzierea predării nu poate depăși 30 de zile. Scopul: un contract pus pe pauză are mereu pe cineva care îl poate scoate din pauză.

**Constante și erori.**
- `MAX_DEFAULT_ADMIN_DELAY` = 30 de zile.
- `DefaultAdminRequired()`: încercare de renunțare la rolul de administrator sau de predare către adresa zero.
- `DefaultAdminDelayTooLong(delay, max)`: întârziere peste 30 de zile, la instalare sau la schimbare.

**Funcțiile moștenite care schimbă starea** (valabile în toate cele cinci contracte; nu le mai repet la fiecare contract):

| Funcție | Cine | Ce face | Erori principale |
|---|---|---|---|
| `grantRole(role, account)` | cine are rolul-administrator al lui `role` (aici, mereu `DEFAULT_ADMIN_ROLE`) | Acordă un rol. Efect imediat, fără întârziere. Emite `RoleGranted` dacă rolul nu era deja acordat. | `AccessControlUnauthorizedAccount`; pentru `DEFAULT_ADMIN_ROLE` mereu `AccessControlEnforcedDefaultAdminRules` (nu poate exista un al doilea administrator) |
| `revokeRole(role, account)` | administratorul | Retrage un rol. Efect imediat. Emite `RoleRevoked`. | `AccessControlUnauthorizedAccount`; pentru `DEFAULT_ADMIN_ROLE` `AccessControlEnforcedDefaultAdminRules` |
| `renounceRole(role, account)` | titularul rolului, pentru sine | Renunță la un rol propriu. | `DefaultAdminRequired` pentru `DEFAULT_ADMIN_ROLE`; `AccessControlBadConfirmation` dacă `account` nu e apelantul |
| `beginDefaultAdminTransfer(newAdmin)` | administratorul | Programează predarea rolului de administrator către `newAdmin`, după `defaultAdminDelay`. Emite `DefaultAdminTransferScheduled`. | `DefaultAdminRequired` dacă `newAdmin` e zero |
| `acceptDefaultAdminTransfer()` | noul administrator programat | Finalizează predarea după expirarea întârzierii. Emite `RoleRevoked` (vechiul) și `RoleGranted` (noul). | `AccessControlInvalidDefaultAdmin` (nu ești cel programat); `AccessControlEnforcedDefaultAdminDelay` (întârzierea nu a trecut) |
| `cancelDefaultAdminTransfer()` | administratorul | Anulează o predare programată. Emite `DefaultAdminTransferCanceled` dacă exista una. | `AccessControlUnauthorizedAccount` |
| `changeDefaultAdminDelay(newDelay)` | administratorul | Programează o nouă întârziere de predare. O creștere intră în vigoare după cel mult 5 zile (`defaultAdminDelayIncreaseWait`); o scădere, după diferența dintre vechea și noua valoare. Emite `DefaultAdminDelayChangeScheduled`. | `AccessControlUnauthorizedAccount` (verificat primul); `DefaultAdminDelayTooLong` peste 30 de zile |
| `rollbackDefaultAdminDelay()` | administratorul | Anulează schimbarea de întârziere programată. Emite `DefaultAdminDelayChangeCanceled`. | `AccessControlUnauthorizedAccount` |

**Funcții de citire moștenite:** `hasRole`, `getRoleAdmin`, `defaultAdmin` (administratorul actual), `owner` (același), `pendingDefaultAdmin` (cine e programat și când), `defaultAdminDelay`, `pendingDefaultAdminDelay`, `defaultAdminDelayIncreaseWait` (5 zile), `supportsInterface`, `DEFAULT_ADMIN_ROLE` (0x00…00), `MAX_DEFAULT_ADMIN_DELAY`.

**De reținut.** Întârzierea protejează **doar** predarea rolului de administrator. Tot ce face administratorul (acordarea unui rol, schimbarea unui parametru) are efect imediat. De aceea administratorul trebuie să fie un multisig; contractele nu pot verifica asta. Constructorul refuză un administrator zero (`AccessControlInvalidDefaultAdmin`) și o întârziere peste 30 de zile (`DefaultAdminDelayTooLong`). Întârzierea zero e acceptată (pentru devnet).

---

## `EDSD`
**Fișier:** `src/settlement/EDSD.sol` (+ `src/interfaces/IEDSD.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este tokenul USD Verified (simbol USDvf), dolarul de decontare al EDMA L2: un ERC-20 cu 6 zecimale. Particularitatea lui sunt **soldurile blocate**: tokeni reali, în portofelul deținătorului, care apar în `balanceOf` dar nu pot ieși din portofel. Singurul mod de a crea USDvf este `mintLocked` (blocat); singurele moduri de a distruge USDvf sunt `reclaim`/`reclaimFor` (lock anulat) și `settleRedemption` (răscumpărare plătită; se arde suma minus taxa de răscumpărare, D-37). După eliberare, USDvf sunt liberi în portofel. **Cât timp tokenul e închis (cum se instalează, D-30)** ei pot fi trimiși doar participanților și nu pot trece pe Ethereum; după `openTransfers()` devin un token obișnuit, transferabil oriunde și transferabil prin punte pe Ethereum.

**Cum se leagă de restul.**
- Este apelat de `TradeSettlement` (care deține `CONTROLLER_ROLE`): `mintLocked` la finanțare, `release` la decontare, `reclaim` la anulare, `getLock` pentru citire.
- Este apelat de deținători (transferuri, `requestRedemption`), de `L2StandardBridge` (care ia USDvf cu `transferFrom` la ieșirea spre Ethereum și îi dă înapoi la întoarcere; cât timp tokenul e închis, preluarea eșuează, pentru că puntea nu poate fi niciodată participant), de `BurnReserve` (care primește jumătate din taxe și mută USDvf la răscumpărările EDM).
- Este apelat de administratorul principal pentru lista de participanți și pentru deschiderea transferurilor.
- El însuși apelează în exterior un singur lucru, opțional: `IHolderVerifier.isVerified` (citire, STATICCALL) la `requestRedemption`, dacă a fost setat un verificator.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (un singur cont, multisig) | Acordă/retrage `CONTROLLER_ROLE`, `REDEEMER_ROLE`, `PAUSER_ROLE` (imediat); `setHolderVerifier`; `setRedemptionFee` (cel mult 1%, D-37); `unpause`; `reclaimFor` pe lock-urile unui controller care nu mai are rolul; lista de participanți (`admitParticipant`, `admitParticipants`, `removeParticipant`, `removeParticipants`); `openTransfers` (o singură dată, definitiv) | Nu poate elibera („release") un lock; nu poate arde lock-ul unui controller încă în funcție; nu poate reda `CONTROLLER_ROLE` unui controller retras definitiv; nu poate renunța la rol; nu poate admite adresa zero, contractul însuși sau un predeploy OP Stack; nu poate închide din nou transferurile după deschidere; nu poate opri ieșirea unui deținător prin răscumpărare (doar pauza o oprește, pentru toți); nu poate stabili o taxă de răscumpărare peste 1% și nu poate schimba taxa unei cereri deja făcute |
| `CONTROLLER_ROLE` (contractul `TradeSettlement`) | `mintLocked`; `release` și `reclaim` pe lock-urile emise de el însuși | Nu poate atinge lock-urile altui controller |
| `REDEEMER_ROLE` (EDMA, operațiunea de răscumpărare) | `settleRedemption`, `rejectRedemption` | Nu poate emite, nu poate atinge lock-uri |
| `PAUSER_ROLE` (cheia „guardian") | `pause` | Nu poate scoate din pauză, nu mută nimic |
| Oricine | Transferuri ERC-20 ale soldului liber (cât timp tokenul e închis, doar către participanți), `approve`, `requestRedemption` | Nu poate muta sold blocat; cât timp tokenul e închis, nu poate trimite USDvf unei adrese care nu e participant |

Nu există un rol separat pentru participanți: admiterea se face la înrolarea unui furnizor, destul de rar pentru Safe-ul de administrare, iar un rol separat ar fi o a doua cheie care poate lărgi cercul. Contractul nu e upgradabil, deci un asemenea rol s-ar putea adăuga doar printr-o instalare nouă (limită cunoscută, întrebarea deschisă O-33 din specificație).

**Ce ține minte (stare).**
- Soldul blocat al fiecărui deținător (`lockedOf`).
- Lock-urile, indexate pe perechea (controller, `lockId`): deținător, sumă, stare (`NONE`, `LOCKED`, `RELEASED`, `RECLAIMED`).
- Suma blocată pe fiecare controller (`lockedByController`) și totalul blocat (`totalLocked`).
- Controllerele retrase definitiv (`isRetiredController`).
- Cererile de răscumpărare: deținător, sumă, referința plății, stare (`NONE`, `PENDING`, `SETTLED`, `REJECTED`), taxa fixată la cerere (`fee`); numărul lor (`redemptionCount`).
- Totaluri: `totalRedeemed` (ars prin răscumpărare, adică suma minus taxa), `totalRedemptionFees` (taxele de răscumpărare transferate destinatarului), `totalReclaimed` (ars prin anulare), `pendingRedemptions` (în escrow acum).
- **Taxa de răscumpărare (D-37):** rata `redemptionFeeBps` (în puncte de bază, 0 la instalare, împachetată în același slot cu `holderVerifier`) și destinatarul `redemptionFeeRecipient` (zero la instalare); constanta publică `MAX_REDEMPTION_FEE_BPS` = 100 (1%).
- Adresa verificatorului de deținători (`holderVerifier`, zero implicit).
- Starea de pauză.
- **Circuitul închis (D-30):** lista de participanți (o hartă privată adresă → da/nu, citită cu `isParticipant`; nu poate fi enumerată pe lanț, se reconstituie din evenimentele `ParticipantSet`) și indicatorul `transfersOpen` (fals la instalare, devine adevărat o singură dată, prin `openTransfers`, și nu mai revine).
- Constante private: intervalul predeploy OP Stack `0x4200…0000`–`0x4200…07ff` (`PREDEPLOY_FIRST`, `PREDEPLOY_LAST`).

**Regula unică de transfer.** Orice debit (transfer, `transferFrom`, ardere, escrow de răscumpărare, plata unei taxe) trebuie să lase soldul deținătorului cel puțin egal cu partea blocată; altfel apare `InsufficientFreeBalance(holder, free, needed)`. Un deținător fără nimic blocat primește eroarea standard OpenZeppelin `ERC20InsufficientBalance`. Nimeni nu poate trimite USDvf la adresa contractului `EDSD` (`InvalidRecipient`), cu o singură excepție: escrow-ul făcut de `requestRedemption`. Regula e aplicată într-o singură funcție internă (`_update` → `_move`), deci acoperă și puntea, și alocările (`approve`/`transferFrom`).

**Regula destinatarului (circuitul închis, D-30).** Tot în `_update`, după verificarea pauzei: cât timp `transfersOpen` e fals, orice mișcare al cărei **destinatar** nu e participant eșuează cu `RecipientNotParticipant(to)`. Asta acoperă `transfer`, `transferFrom`, taxele plătite la `release`, emiterea din `mintLocked` și orice preluare făcută de alt contract (`L2StandardBridge`, `BurnReserve`). Un transfer de sumă zero către un neparticipant eșuează și el (regula nu se uită la sumă); o intrare de taxă zero e sărită ca înainte (nu se mișcă nimic). Sunt scutite trei mișcări: arderile (`reclaim`, `reclaimFor`, partea arsă din `settleRedemption`; destinatar zero), escrow-ul de răscumpărare (destinatar = contractul, doar în timpul `requestRedemption`) și returul din `rejectRedemption`, care trece direct prin `_move` și ajunge mereu la deținătorul care a cerut, admis sau nu, și în pauză. Taxa de răscumpărare pe care `settleRedemption` o transferă destinatarului ei **nu** e scutită: trece prin `_update`, deci prin pauză și prin regula de participant. **Expeditorul nu e verificat niciodată.** Pe scurt: poate **deține** oricine era participant când a primit (plus un deținător a cărui răscumpărare a fost respinsă); poate **primi** doar un participant; **ieșirea** este răscumpărarea. După `openTransfers()` lista nu mai e citită, iar tokenul se comportă exact ca înainte de D-30.

**Invariante declarate.** Pentru orice deținător `balanceOf >= lockedOf`; `totalLocked` = suma lock-urilor `LOCKED` ≤ `totalSupply`; soldul contractului ≥ `pendingRedemptions`; `totalRedeemed + totalRedemptionFees` = suma sumelor cererilor `SETTLED`; taxa fiecărei cereri e fixată la cerere, e în cenți întregi, e cel mult suma cererii și cel mult `suma × MAX_REDEMPTION_FEE_BPS / 10000` rotunjit la cent în sus de la jumătate (R-1, R-2 în specificație). Cât timp `transfersOpen` e fals: o adresă care n-a fost niciodată participant nu deține USDvf (nu poate primi nimic), iar niciun predeploy OP Stack (printre ele `L2StandardBridge`) nu deține USDvf.

### Funcții care schimbă starea

#### `mintLocked(holder, lockId, amount, paymentRef)`
- **Cine o poate apela:** `CONTROLLER_ROLE`; doar când tokenul nu e în pauză.
- **Ce face, pas cu pas:**
  1. Verifică datele: deținător nenul și diferit de contract, sumă > 0, `lockId` nenul, `paymentRef` nenul.
  2. Caută lock-ul (apelant, `lockId`); trebuie să nu fi fost folosit niciodată de acest controller.
  3. Scrie lock-ul: deținător, sumă, stare `LOCKED`.
  4. Emite (mint) `amount` USDvf în portofelul deținătorului.
  5. Crește `lockedOf(holder)`, `lockedByController(apelant)` și `totalLocked` cu `amount`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount` (fără rol); `EnforcedPause` (pauză); `ZeroAddress` (deținător zero); `InvalidRecipient` (deținătorul e contractul `EDSD`); `ZeroAmount`; `ZeroLockId`; `ZeroReference` (`paymentRef` zero); `LockIdAlreadyUsed` (controllerul a mai folosit acest id, în orice stare); `RecipientNotParticipant(holder)` (tokenul e închis și deținătorul nu e participant).
- **Ce evenimente emite:** `Transfer(0, holder, amount)`; `LockedMint(lockId, holder, amount, paymentRef, controller)`.
- **De reținut:** Cât timp tokenul e închis, furnizorul trebuie admis **înainte** de finanțarea comenzii; altfel `TradeSettlement.fundOrder` eșuează întreg. Admiterea nu se face automat aici, intenționat: altfel operatorul de decontare ar putea lărgi cercul. Același `lockId` sub două controllere înseamnă două lock-uri fără legătură. Un id folosit o dată nu mai poate fi refolosit de același controller, nici după eliberare sau anulare. Contractul nu verifică dacă banii cumpărătorului au sosit: asta e declarația operatorului.

#### `release(lockId, feeRecipients[], feeAmounts[])` → `net`
- **Cine o poate apela:** `CONTROLLER_ROLE`, doar pe lock-urile proprii; doar fără pauză.
- **Ce face, pas cu pas:**
  1. Verifică faptul că cele două liste au aceeași lungime.
  2. Caută lock-ul (apelant, `lockId`); trebuie să fie `LOCKED`.
  3. Marchează lock-ul `RELEASED` și scade suma din `lockedOf`, `lockedByController`, `totalLocked`. (Deblocarea se face înainte de taxe, altfel regula de transfer le-ar bloca.)
  4. Pentru fiecare destinatar de taxă: verifică să nu fie zero, contractul `EDSD` sau deținătorul lock-ului; dacă suma e zero, trece mai departe; altfel adună la total, verifică totalul ≤ suma lock-ului și transferă taxa din portofelul deținătorului către destinatar (fără nevoie de alocare).
  5. Calculează `net = sumă − total taxe` și îl întoarce.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `LengthMismatch`; `LockNotLocked(lockId, state)` (lock inexistent pentru acest controller, deja eliberat sau anulat); `ZeroAddress` (destinatar zero); `InvalidRecipient` (destinatarul e contractul); `FeeRecipientIsHolder` (destinatarul e chiar deținătorul, indiferent de sumă); `FeesExceedAmount`; `RecipientNotParticipant(destinatar)` (tokenul e închis și destinatarul unei taxe nenule nu e participant; lock-ul rămâne `LOCKED`, pentru că totul se anulează).
- **Ce evenimente emite:** câte un `Transfer` pentru fiecare taxă nenulă; `Released(lockId, holder, gross, feeTotal, net, controller)`.
- **De reținut:** Deținătorul **nu** trebuie să fie participant la eliberare: net-ul nu se mișcă, rămâne în portofelul lui. Un deținător scos din listă își vede deci lock-urile eliberate normal. Regulile de destinatar (zero, contractul, deținătorul) se verifică și pentru o taxă zero; regula de participant, nu (taxa zero e sărită, nu se mișcă nimic). Dacă un destinatar de taxă ajunge să fie chiar furnizorul, eliberarea eșuează (altfel „taxa" n-ar ieși din portofel, dar ar apărea plătită în evenimente).

#### `reclaim(lockId, refundRef)`
- **Cine o poate apela:** `CONTROLLER_ROLE`, doar pe lock-urile proprii. **Funcționează și în pauză.**
- **Ce face, pas cu pas:**
  1. Verifică `refundRef` nenul.
  2. Caută lock-ul (apelant, `lockId`); trebuie să fie `LOCKED`.
  3. Îl marchează `RECLAIMED`; scade suma din `lockedOf`, `lockedByController`, `totalLocked`; crește `totalReclaimed`.
  4. Arde suma din portofelul deținătorului (ocolind pauza, nu și regula de transfer).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroReference`; `LockNotLocked`.
- **Ce evenimente emite:** `Transfer(holder, 0, amount)`; `Reclaimed(lockId, holder, amount, refundRef, controller)`.
- **De reținut:** Rambursarea către cumpărător se face în afara lanțului, sub referința `refundRef`. Un lock deja eliberat nu mai poate fi recuperat (decizia D-21).

#### `reclaimFor(controller, lockId, refundRef)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`. **Funcționează și în pauză.**
- **Ce face, pas cu pas:**
  1. Verifică că `controller` **nu** mai are `CONTROLLER_ROLE`.
  2. Face exact ce face `reclaim`, dar pe lock-ul (`controller`, `lockId`).
  3. La primul apel pe acel controller, îl marchează retras definitiv (`isRetiredController = true`).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ControllerStillActive` (controllerul are încă rolul); `ZeroReference`; `LockNotLocked`.
- **Ce evenimente emite:** `Transfer(holder, 0, amount)`; `Reclaimed(...)` cu acel controller; `ControllerRetiredForGood(controller)` o singură dată.
- **De reținut:** Este calea de ieșire când un contract de decontare și-a pierdut rolul cu lock-uri încă deschise. După primul `reclaimFor`, rolul `CONTROLLER_ROLE` nu mai poate fi acordat acelui contract (`ControllerRetired`), pentru că el nu a aflat că lock-ul i-a fost ars. Regula de migrare: un contract de decontare își păstrează rolul până când `lockedByController(contract)` ajunge la zero.

#### `requestRedemption(amount, payoutRef)` → `redemptionId`
- **Cine o poate apela:** oricine are USDvf liberi; doar fără pauză.
- **Ce face, pas cu pas:**
  1. Verifică suma > 0 și `payoutRef` nenul.
  2. Dacă e setat un verificator, îl întreabă dacă apelantul e verificat.
  3. Fixează taxa de răscumpărare (D-37): zero dacă rata e zero sau dacă apelantul e chiar destinatarul taxei; altfel `CentMath.fee(amount, redemptionFeeBps)`, adică rata aplicată sumei, rotunjită la cent (un cent = 10^4 unități de bază) în sus de la jumătate de cent. Verifică, defensiv, taxa ≤ suma.
  4. Atribuie un id nou (1, 2, 3…), scrie cererea în stare `PENDING`, cu taxa fixată, crește `pendingRedemptions` cu toată suma.
  5. Mută **toată** suma din portofelul apelantului în contractul `EDSD` (escrow); doar sold liber.
- **Când refuză (erori):** `EnforcedPause`; `ZeroAmount`; `ZeroReference`; `HolderNotVerified` (verificatorul spune nu); `InsufficientFreeBalance` sau `ERC20InsufficientBalance` (sold liber insuficient); `FeesExceedAmount` (taxa peste sumă; nu se poate întâmpla cu rata de cel mult 1%); orice eroare a verificatorului.
- **Ce evenimente emite:** `Transfer(holder, EDSD, amount)`; `RedemptionRequested(redemptionId, holder, amount, fee, payoutRef)`.
- **De reținut:** Taxa se fixează la cerere și nu se mai schimbă: o schimbare ulterioară a ratei nu atinge cererile deja făcute. Exemple la 0,5%: 356.400,00 → 1.782,00; 100.000,00 → 500,00; 0,01 → 0,00. Suma cererii nu trebuie să fie în cenți întregi; taxa e mereu în cenți întregi. Cererea nu are termen și nu poate fi retrasă de deținător; rămâne `PENDING` până acționează răscumpărătorul. Verificarea KYC se face în afara lanțului (D-22); verificatorul pe lanț e opțional și implicit nesetat. Escrow-ul nu e supus regulii de participant: cât timp tokenul e închis, răscumpărarea e **singura ieșire** pentru un deținător care nu (mai) e participant și rămâne deschisă oricui are USDvf liberi, cu singurele condiții dinainte (pauza și verificatorul opțional).

#### `settleRedemption(redemptionId)`
- **Cine o poate apela:** `REDEEMER_ROLE`; doar fără pauză.
- **Ce face, pas cu pas:**
  1. Cererea trebuie să fie `PENDING`.
  2. O marchează `SETTLED`; scade `pendingRedemptions` cu toată suma; crește `totalRedeemed` cu `suma − taxă`.
  3. Arde `suma − taxă` din escrow.
  4. Dacă taxa e nenulă: crește `totalRedemptionFees` și transferă taxa din escrow către destinatarul taxei setat **în acest moment** (prin `_update`: pauza și regula de participant se aplică).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `RedemptionNotPending`; cu taxă nenulă și `RecipientNotParticipant(destinatar)` (tokenul e închis și destinatarul taxei nu e participant) sau `ERC20InvalidReceiver(0)` (administratorul a oprit taxa cu destinatar zero cât timp cererea aștepta). În ambele cazuri cererea rămâne `PENDING` și poate fi respinsă.
- **Ce evenimente emite:** `Transfer(EDSD, 0, suma − taxă)`; dacă e taxă, `Transfer(EDSD, destinatar, taxă)`; `RedemptionSettled(redemptionId, holder, burned, fee)`.
- **De reținut:** Se apelează după ce EDMA a plătit dolarii în afara lanțului; plata nu e vizibilă pe lanț. Taxa rămâne în circulație ca USDvf la destinatar, deci rămâne în `totalSupply`; din circulație iese doar `suma − taxă`. Cu rata zero, funcția se comportă exact ca înainte de D-37.

#### `rejectRedemption(redemptionId, reason)`
- **Cine o poate apela:** `REDEEMER_ROLE`. **Funcționează și în pauză.**
- **Ce face, pas cu pas:**
  1. Cererea trebuie să fie `PENDING`.
  2. O marchează `REJECTED`; scade `pendingRedemptions`.
  3. Returnează **toată** suma din escrow deținătorului, ca sold liber. Nu se percepe nicio taxă (taxa fixată rămâne scrisă în cerere, nefolosită).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `RedemptionNotPending`.
- **Ce evenimente emite:** `Transfer(EDSD, holder, amount)`; `RedemptionRejected(redemptionId, holder, amount, reason)`.
- **De reținut:** În pauză tokenii se întorc, dar nu pot fi mutați mai departe până la ridicarea pauzei. Returul nu e supus regulii de participant: USDvf ajung mereu înapoi la deținătorul care a cerut, chiar dacă între timp a fost scos din listă.

#### `setHolderVerifier(verifier)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face:** setează (sau șterge, cu adresa zero) contractul care spune cine poate cere răscumpărare.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; adresă nenulă fără cod → `VerifierNotContract(verifier)`.
- **Ce evenimente emite:** `HolderVerifierSet(verifier)`.
- **De reținut:** Se acceptă doar zero (fără verificare) sau o adresă cu cod: un apel către o adresă fără cod nu întoarce date, deci toate cererile ar eșua. Că un contract cu cod răspunde corect la `isVerified` ține de administrator: un verificator care eșuează face ca **toate** cererile de răscumpărare să eșueze până la corectare. Verificatorul nu limitează transferurile.

#### `setRedemptionFee(bps, recipient)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`. Funcționează și în pauză (nu mișcă nimic).
- **Ce face:** setează rata taxei de răscumpărare (în puncte de bază) și destinatarul ei, pentru cererile făcute de acum înainte (D-37). `(0, adresa zero)` oprește taxa.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `RedemptionFeeTooHigh(bps, maxBps)` peste `MAX_REDEMPTION_FEE_BPS` (100); `ZeroAddress` pentru destinatar zero cu rată nenulă; `InvalidRecipient(recipient)` pentru contractul `EDSD` sau o adresă din intervalul predeploy OP Stack (indiferent de rată); `RecipientNotParticipant(recipient)` pentru un destinatar nenul care nu e participant cât timp tokenul e închis.
- **Ce evenimente emite:** `RedemptionFeeSet(bps, recipient)`.
- **De reținut:** Cererile deja făcute își păstrează taxa; ea merge însă la destinatarul în vigoare la `settleRedemption`. Destinatarul nu plătește taxă pentru propriile răscumpărări. Scriptul de instalare lasă taxa la zero, cu excepția cazului în care variabila `EDSD_REDEMPTION_FEE_BPS` dă o rată; atunci destinatarul e trezoreria. Taxa se aplică oricărei răscumpărări: tokenul nu poate ști din ce comandă provine un USDvf. `EDSD` nu împarte taxa între trezorerie și rezerva de ardere: ea merge întreagă la destinatar.

#### `pause()` / `unpause()`
- **Cine o poate apela:** `pause` — `PAUSER_ROLE`; `unpause` — doar `DEFAULT_ADMIN_ROLE`.
- **Ce face:** oprește, respectiv repornește, orice mișcare de tokeni: `transfer`, `transferFrom`, `mintLocked`, `release`, `requestRedemption`, `settleRedemption`. Rămân posibile: `reclaim`, `reclaimFor`, `rejectRedemption`, `approve`, administrarea rolurilor, lista de participanți, `openTransfers` și `setRedemptionFee` (nu mișcă nimic), toate citirile. Pauza se verifică înaintea regulii de participant: un token închis și în pauză răspunde `EnforcedPause`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause` (deja în pauză); `ExpectedPause` (unpause fără pauză).
- **Ce evenimente emite:** `Paused(account)` / `Unpaused(account)`.
- **De reținut:** O pauză a USDvf oprește și puntea spre Ethereum, și `BurnReserve.openBuyback`/`cancelBuyback`/`sweepAfterCap`.

#### `transfer`, `transferFrom`, `approve` (ERC-20 standard)
- **Cine o poate apela:** oricine.
- **Ce face:** transferă sold liber, respectiv setează o alocare. `transferFrom` consumă alocarea și apoi aplică aceeași regulă.
- **Când refuză (erori):** `ERC20InvalidReceiver` (destinatar zero); `InvalidRecipient` (destinatar = contractul `EDSD`; are prioritate față de regula de participant); `EnforcedPause`; `RecipientNotParticipant(to)` (tokenul e închis și destinatarul nu e participant, inclusiv pentru sumă zero și pentru un transfer către sine al unui deținător scos din listă); `InsufficientFreeBalance` / `ERC20InsufficientBalance`; `ERC20InsufficientAllowance` (la `transferFrom`); `ERC20InvalidSpender`/`ERC20InvalidApprover` (la `approve` cu adrese zero).
- **Ce evenimente emite:** `Transfer`, `Approval`.
- **De reținut:** La `transferFrom` contează doar destinatarul, nu cel care cheltuie alocarea: o alocare nu deschide ușa unui neparticipant. `approve` nu e restricționat.

#### `admitParticipant(account)` / `admitParticipants(accounts[])`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`. Funcționează și în pauză.
- **Ce face:** adaugă adresa (adresele) în lista celor care pot primi USDvf cât timp tokenul e închis. Idempotent: o adresă deja admisă e sărită fără eveniment. Varianta cu listă e „totul sau nimic": o adresă refuzată anulează tot lotul.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ParticipantNotAllowed(account)` pentru adresa zero, contractul `EDSD` însuși sau o adresă din intervalul predeploy OP Stack `0x4200…0000`–`0x4200…07ff` (printre ele `L2StandardBridge`, `0x4200…0010`).
- **Ce evenimente emite:** `ParticipantSet(account, true)`, doar la o schimbare.
- **De reținut:** Admiterea e decizia administratorului, după înrolarea în afara lanțului (KYC, procedura `ops/runbooks/routine-participants.md`); contractul nu poate deosebi un furnizor înrolat de orice altă adresă. Pentru că puntea nu poate fi admisă, cât timp tokenul e închis nimic nu poate trece pe Ethereum. După deschidere lista nu mai e citită, dar funcțiile rămân apelabile.

#### `removeParticipant(account)` / `removeParticipants(accounts[])`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`. Funcționează și în pauză.
- **Ce face:** scoate adresa (adresele) din listă. Idempotent: o adresă care nu e în listă e sărită fără eveniment (nu există refuz pentru intervalul predeploy aici).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`.
- **Ce evenimente emite:** `ParticipantSet(account, false)`, doar la o schimbare.
- **De reținut:** Scoaterea oprește doar **primirea**. Adresa își păstrează soldul și lock-urile; lock-urile ei se eliberează în continuare (net-ul rămâne la ea, taxele merg la destinatari) sau se anulează; poate răscumpăra și poate plăti un participant. Nu e o înghețare. Trezoreria și `BurnReserve` nu trebuie scoase cât timp tokenul e închis: fiecare decontare ar eșua.

#### `openTransfers()`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`. Funcționează și în pauză (nu mișcă nimic).
- **Ce face:** pune `transfersOpen = true`, definitiv. De acum orice adresă poate primi USDvf, lista nu mai e citită, iar tokenul se comportă exact ca înainte de D-30 (inclusiv trecerea pe Ethereum, odată instalat `L1EDSD`).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `TransfersAlreadyOpen()` la al doilea apel.
- **Ce evenimente emite:** `TransfersOpened(by)`.
- **De reținut:** **Ireversibil:** nu există funcție de închidere. Se apelează doar pe baza deciziei înregistrate a proprietarului. Ordinea pentru deschidere: `openTransfers()` (nu e nevoie de alte admiteri), apoi instalarea `L1EDSD` cu `script/bridge/deploy-l1-edsd.js` (care refuză cât timp tokenul e închis) și pornirea monitorizării punții. Pauza rămâne instrumentul de urgență și după deschidere.

#### `grantRole` (comportament special) și restul funcțiilor moștenite
- Ca în secțiunea `PermanentAdmin`, cu o regulă în plus: `grantRole(CONTROLLER_ROLE, cont)` refuză cu `ControllerRetired(cont)` un controller retras de `reclaimFor`. Celelalte roluri nu sunt afectate.

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `name()` / `symbol()` / `decimals()` | „USD Verified" / „USDvf" / 6. |
| `balanceOf(holder)` | Soldul total, inclusiv partea blocată. |
| `lockedOf(holder)` | Partea blocată din sold. |
| `freeBalanceOf(holder)` | `balanceOf − lockedOf`: cât poate ieși. |
| `lockedByController(controller)` | Suma lock-urilor `LOCKED` ale unui controller; trebuie să fie zero înainte de a-i retrage rolul. |
| `isRetiredController(controller)` | Dacă acel controller a fost retras definitiv prin `reclaimFor`. |
| `getLock(controller, lockId)` | Lock-ul (controller, deținător, sumă, stare); totul zero dacă nu există. |
| `getRedemption(redemptionId)` | Cererea de răscumpărare (deținător, sumă, `payoutRef`, stare, taxa fixată la cerere). |
| `totalSupply()` | Toți USDvf existenți (inclusiv cei din escrow-ul punții și al răscumpărărilor). |
| `totalLocked()` | Suma tuturor lock-urilor `LOCKED`. |
| `totalRedeemed()` / `totalReclaimed()` | Total ars prin răscumpărare (suma minus taxa) / prin anulare. |
| `totalRedemptionFees()` | Totalul taxelor de răscumpărare transferate destinatarului; împreună cu `totalRedeemed` dă suma cererilor decontate. |
| `redemptionFeeBps()` / `redemptionFeeRecipient()` | Rata taxei de răscumpărare în vigoare (puncte de bază; 0 la instalare) / destinatarul ei (zero la instalare). |
| `MAX_REDEMPTION_FEE_BPS()` | 100: cea mai mare rată acceptată (1%). |
| `pendingRedemptions()` | USDvf în escrow pentru cereri `PENDING` (contor propriu, nu soldul contractului). |
| `redemptionCount()` | Numărul de cereri făcute; și id-ul ultimei (pornesc de la 1). |
| `holderVerifier()` | Adresa verificatorului (zero = niciunul). |
| `transfersOpen()` | Fals la instalare (circuit închis); adevărat după `openTransfers`, pentru totdeauna. |
| `isParticipant(account)` | Dacă adresa e în lista de participanți. Contează doar cât timp `transfersOpen()` e fals. Lista întreagă nu se poate citi pe lanț; se reconstituie din `ParticipantSet`. |
| `paused()` | Dacă tokenul e în pauză. |
| `allowance(owner, spender)` | Alocarea ERC-20. |
| `CONTROLLER_ROLE` / `REDEEMER_ROLE` / `PAUSER_ROLE` | `keccak256("CONTROLLER_ROLE")` / `keccak256("REDEEMER_ROLE")` / `keccak256("PAUSER_ROLE")`. |

### Evenimente

| Eveniment | Când apare |
|---|---|
| `LockedMint(lockId, holder, amount, paymentRef, controller)` | La fiecare `mintLocked`. |
| `Released(lockId, holder, gross, feeTotal, net, controller)` | La fiecare `release`. |
| `Reclaimed(lockId, holder, amount, refundRef, controller)` | La `reclaim` și `reclaimFor`. |
| `ControllerRetiredForGood(controller)` | La primul `reclaimFor` pe un controller. |
| `RedemptionRequested(id, holder, amount, fee, payoutRef)` | La `requestRedemption`; `fee` e taxa fixată pentru cerere. |
| `RedemptionSettled(id, holder, burned, fee)` | La `settleRedemption`; `burned` = suma − taxa, `fee` a mers la destinatar. |
| `RedemptionFeeSet(bps, recipient)` | La `setRedemptionFee`. |
| `RedemptionRejected(id, holder, amount, reason)` | La `rejectRedemption`. |
| `HolderVerifierSet(verifier)` | La `setHolderVerifier`. |
| `ParticipantSet(account, admitted)` | La admiterea (`true`) sau scoaterea (`false`) unui participant, doar când starea se schimbă. |
| `TransfersOpened(by)` | O singură dată, la `openTransfers`. |
| `Transfer` / `Approval` | Standard ERC-20 (inclusiv mint și burn). |
| `Paused` / `Unpaused` | La pauză / reluare. |
| `RoleGranted` / `RoleRevoked` și evenimentele de predare a administratorului | Vezi `PermanentAdmin`. |

### Limite și lucruri de știut
- **Rădăcina încrederii este `CONTROLLER_ROLE`.** Administratorul îl poate acorda oricui, imediat; un controller poate emite USDvf blocați și îi poate elibera fără nicio altă verificare. Deci cine are cheia de administrator poate crea USDvf liberi. Nimic pe lanț nu împiedică asta (limită acceptată, „money F7"). Administratorul trebuie să fie multisig, rolul trebuie dat doar contractelor de decontare auditate, iar evenimentele `RoleGranted` trebuie monitorizate.
- **Nu există eliberare de către administrator.** USDvf liberi apar doar prin `release` al unui controller.
- **Retragerea unui controller îi îngheață lock-urile.** Ieșirile sunt două și se exclud: rolul redat aceluiași contract, sau `reclaimFor` lock cu lock (care îl retrage definitiv).
- **Tokenul nu dovedește rezerve.** Răscumpărarea, verificarea deținătorilor și rambursările după anulare se fac în afara lanțului. Clasificarea juridică nu a fost analizată (O-9).
- **Nu există listă neagră.** Nu se poate îngheța un singur deținător; singurul control este pauza întregului token. Lista de participanți nu e o listă neagră: scoaterea din ea oprește doar primirea.
- **Taxa de răscumpărare (D-37)** e cel mult 1%, fixată la cerere, luată doar la decontare, niciodată la respingere; implicit zero. Cât timp tokenul e închis, destinatarul ei trebuie să rămână participant: scos din listă, blochează decontarea cererilor cu taxă până la readmitere (cererile pot fi respinse). Eroarea nouă: `RedemptionFeeTooHigh(bps, maxBps)`.
- **În pauză** nu se mișcă nimic în afară de `reclaim`, `reclaimFor`, `rejectRedemption`; ce eliberează acestea rămâne nemișcat până la ridicarea pauzei.
- **Circuitul închis (D-30) depinde de administrator.** El singur decide cine intră, imediat și fără altă verificare. Un administrator compromis poate admite orice adresă sau poate **deschide transferurile, ireversibil**. Evenimentele `ParticipantSet` și `TransfersOpened` trebuie monitorizate.
- **Cine deține nu e același lucru cu cine e admis.** Poate deține USDvf oricine era participant când a primit; mulțimea deținătorilor poate fi mai mare decât lista actuală.
- **Răscumpărarea e singura ieșire cât timp tokenul e închis.** O pauză lungă lasă deținătorii fără nicio ieșire până la ridicarea ei.
- **Erorile circuitului închis:** `RecipientNotParticipant(account)` (destinatar neadmis, cât timp tokenul e închis); `ParticipantNotAllowed(account)` (adresă care nu poate fi admisă); `TransfersAlreadyOpen()` (al doilea `openTransfers`).
- **Neschimbabil după instalare:** numele, simbolul, zecimalele, regulile, maximul de 1% al taxei de răscumpărare; rolurile, verificatorul, lista de participanți, rata și destinatarul taxei de răscumpărare se pot schimba; `transfersOpen` se poate schimba o singură dată, din fals în adevărat.

---

## `TradeSettlement`
**Fișier:** `src/settlement/TradeSettlement.sol` (+ `src/interfaces/ITradeSettlement.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este escrow-ul pe etape pentru comenzile de cumpărare. O comandă are un furnizor, o valoare totală în USDvf, un „coridor" (folosit pentru taxe) și un program fix de 1–32 de etape, fiecare cu o pondere și o schemă PoV. La finanțare se emit toate tranșele ca USDvf blocați în portofelul furnizorului. Fiecare tranșă se eliberează într-o singură tranzacție, `settle`, doar dacă poarta PoV spune PASS pentru acea etapă. Nimeni (nici operatorul, nici administratorul) nu poate elibera o tranșă altfel.

**Comenzi de piață (marketplace, deciziile D-32–D-36 și D-38–D-43, 8 decembrie 2026).** Pe lângă comenzile obișnuite, contractul ține **comenzi de piață** (`isMarketOrder`): sume explicite pe etape, în cenți întregi (1–64 de etape); o organizație a clientului (`clientOrg`) și, opțional, o organizație arbitru (`arbiterOrg`); pe fiecare etapă o organizație independentă (`independentOrg`), sau zero pentru o etapă de avans aprobată doar de client; până la 16 alocări pe etapă către subfurnizori, plătite din lock-ul etapei la decontare; calea arbitrului pentru o etapă înghețată; înlocuirea etapelor nedecontate (`amendMilestones`). Comenzile obișnuite nu au nimic din acestea și se comportă exact ca înainte. Funcțiile noi sunt descrise mai jos, după `settle`.

**Fișiere și modul.** Starea contractului s-a mutat în `src/settlement/TradeSettlementStorage.sol` (contract abstract moștenit primul, deci numerele sloturilor s-au schimbat; fostele variabile publice `treasury`, `burnReserve`, `receiptCount`, `orderCount` sunt acum funcții explicite, cu același ABI). Codul funcțiilor `createMarketOrder`, `allocate`, `acceptAllocation`, `revokeAllocation`, `amendMilestones`, `setMaxAdvanceBps` și `setArbitrationSchema` este în modulul `src/settlement/TradeSettlementMarket.sol`, creat de constructorul `TradeSettlement` (CREATE, argumente `(edsd, registry, appId)`; adresa: `marketModule()`, imutabilă). `TradeSettlement` verifică rolul, pauza și reintrarea, apoi rulează codul modulului prin DELEGATECALL: același stocaj, aceeași adresă, deci față de `EDSD` apelantul rămâne `TradeSettlement`. Apelat direct, modulul refuză orice cu `OnlyDelegateCall()`; nu ține bani și nu are niciun rol. Mărimi: `TradeSettlement` 22.082 de octeți (buget 22.500, limita EIP-170 24.576), `TradeSettlementMarket` 10.475, codul de inițializare al `TradeSettlement` 34.571 (limita 49.152).

**Cum se leagă de restul.**
- Apelează `EDSD` (`mintLocked`, `release`, `reclaim`, `getLock`); are nevoie de `CONTROLLER_ROLE` pe `EDSD`.
- Apelează `PoVGate.verify` (verificarea dovezii) și `PoVGate.getRecord` (la reconstruirea chitanței); apelează `PoVRegistry.getSchema` la crearea comenzii.
- Apelează `FeeRouter` (`FEE_MILESTONE` la instalare, `feeTerms` și `trancheCap` la finanțare, `computeFee` la decontare). Pentru comenzile de piață citește termenii sub codurile `MARKET_RELEASE_FEE` și `TRANSFER_FEE` și calculează singur sumele, în cenți întregi (biblioteca `CentMath`), fără `computeFee`.
- Pentru comenzile de piață apelează și `PoVRegistry.getAttestor(appId, atestator)` (organizația fiecărui atestator, la decontare și la crearea comenzii) și `EDSD.isParticipant` / `EDSD.transfersOpen` (dacă un subfurnizor poate primi).
- Trimite taxele (prin `EDSD.release`) la `treasury` și la `burnReserve` (contractul `BurnReserve`); la o etapă de piață, în același apel, și plățile către subfurnizori.
- Este apelat de operatorul EDMA (creare, finanțare, înghețare, anulare; alocări și modificări pentru comenzile de piață) și de oricine pentru `settle`.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (multisig) | Acordă/retrage `OPERATOR_ROLE` și `PAUSER_ROLE`; `setTreasury`; `setBurnReserve`; `unpause`; `setMaxAdvanceBps`; `setArbitrationSchema` | Nu poate elibera tranșe, nu poate schimba o comandă, nu poate schimba poarta, tokenul sau routerul de taxe |
| `OPERATOR_ROLE` (operatorul EDMA) | `createOrder`, `fundOrder`, `setFrozen`, `cancelMilestone`, `cancelOrder`; `createMarketOrder`, `fundMarketOrder`, `allocate`, `acceptAllocation`, `revokeAllocation`, `amendMilestones` | Nu poate elibera o tranșă; nu poate plăti un subfurnizor în afara lui `settle`; nu poate lua înapoi USDvf eliberați; nu poate modifica programul unei comenzi obișnuite; la o comandă de piață nu poate atinge etapele decontate |
| `PAUSER_ROLE` (guardian) | `pause` | Nu poate relua |
| Oricine | `settle` | Nu alege aplicația, subiectul sau schema; furnizează doar cele două hash-uri și atestările |

Constructorul acordă doar rolul de administrator. Aplică celor doi destinatari ai taxelor aceleași reguli ca `setTreasury` / `setBurnReserve` (`ZeroAddress`, `InvalidRecipient`).

**Ce ține minte (stare).**
- Fix la instalare (imutabile): adresa porții (`gate`), a registrului PoV (`registry`, citit din poartă), a tokenului (`edsd`), a routerului de taxe (`feeRouter`), id-ul aplicației PoV (`appId`), codul taxei de etapă.
- Modificabile de administrator: `treasury`, `burnReserve`.
- Contoare: `orderCount`, `receiptCount`.
- Pentru fiecare comandă: furnizor, stare (`NONE`, `CREATED`, `FUNDED`, `COMPLETED`, `CANCELLED`), număr de etape, etape încă deschise, etape decontate, coridor, valoare totală, taxe încasate până acum, referința plății, iar după finanțare rata taxei și plafonul cumulat (fixate).
- Pentru fiecare etapă: pondere, schemă, stare (`NONE`, `PENDING`, `SETTLED`, `CANCELLED`, `REPLACED`), înghețată sau nu, suma tranșei, plafonul taxei pe tranșă (fixat la finanțare), iar după decontare: id-ul înregistrării PoV, id-ul chitanței, taxa, partea trezoreriei, momentul. `REPLACED` apare doar la comenzile de piață (înlocuită de `amendMilestones`) și e finală, ca `SETTLED` și `CANCELLED`.
- Lista id-urilor de etape ale fiecărei comenzi și un indicator de la fiecare chitanță la comanda și etapa ei.
- Comenzi de piață: indicatorul `market` (octetul liber din primul slot al comenzii, deci o decontare obișnuită nu citește niciun slot în plus); pe comandă `MarketOrderData` (3 sloturi: `clientOrg`, `arbiterOrg`, `maxAdvanceBps` copiat la creare, `transferFeeBps` și `transferFeeCapBps` fixate la finanțare, `transferFeesCharged`); pe etapă `MarketMilestoneData` (3 sloturi: `independentOrg`, `allocatedLive`, `allocationCount`, `transferFee`); pe etapă `AllocationData[16]` (câte un slot: adresa subfurnizorului, starea, suma `uint88`). Parametri globali: `_maxAdvanceBps`, `_arbitrationSchemaId`. `milestoneCount` al comenzii numără toate intrările, inclusiv cele `REPLACED`; `openCount` pe cele `PENDING`.

### Funcții care schimbă starea

#### `createOrder(orderId, supplier, corridorId, totalValue, milestones[])`
- **Cine o poate apela:** `OPERATOR_ROLE`; doar fără pauză.
- **Ce face, pas cu pas** (nu verifică dacă furnizorul e participant USDvf; vezi `fundOrder`):
  1. Verifică: `orderId` nenul și nefolosit; furnizor nenul; furnizorul nu e trezoreria sau rezerva de ardere actuale; furnizorul nu e o adresă de sistem (intervalul predeploy OP Stack `0x4200…0000`–`0x4200…07ff`, contractul `EDSD`, acest contract); `0 < totalValue ≤ 2^160 − 1`; 1–32 de etape.
  2. Pentru fiecare etapă: id nenul, pondere > 0, id neduplicat; schema trebuie să fie activă în registru pentru această aplicație **și** să fie o schemă globală („shared fact", la care rețeaua aprobă cheile atestatorilor).
  3. Calculează tranșa: `totalValue × pondere / 10000`, rotunjit în jos; ultima etapă ia restul, ca suma tranșelor să fie exact `totalValue`. Tranșa trebuie să fie > 0.
  4. Verifică suma ponderilor = 10000 (100%).
  5. Scrie comanda în starea `CREATED`; crește `orderCount`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `ZeroOrderId`; `OrderExists`; `ZeroAddress`; `SupplierIsFeeRecipient`; `SupplierNotAllowed`; `ZeroTotalValue`; `TotalValueTooLarge`; `InvalidMilestoneCount`; `ZeroMilestoneId`; `ZeroWeight`; `DuplicateMilestone`; `SchemaNotActive` (schemă necunoscută, dezactivată sau a altei aplicații); `SchemaNotGlobal`; `ZeroTranche`; `WeightsNotHundredPercent`.
- **Ce evenimente emite:** `OrderCreated(orderId, supplier, corridorId, totalValue, milestoneCount)`.
- **De reținut:** Programul, furnizorul, totalul și schemele sunt fixe pentru totdeauna; nicio funcție nu le schimbă. Un id de comandă se folosește o singură dată. `MAX_MILESTONES` = 32. Exemplu: comandă de 100.000 USDvf cu etape de 20/20/30/30% → tranșe de 20.000, 20.000, 30.000, 30.000.

#### `fundOrder(orderId, paymentRef)`
- **Cine o poate apela:** `OPERATOR_ROLE`; doar fără pauză.
- **Ce face, pas cu pas:**
  1. Comanda trebuie să existe și să fie `CREATED`; `paymentRef` nenul.
  2. Citește de la `FeeRouter` termenii de taxă în vigoare acum pentru coridorul comenzii (rată și plafon cumulat).
  3. Trece comanda în `FUNDED`, salvează `paymentRef` și termenii de taxă.
  4. Pentru fiecare etapă: citește plafonul pe tranșă (`trancheCap`) și îl salvează; apoi cere `EDSD.mintLocked(furnizor, subjectOf(orderId, milestoneId), tranșă, paymentRef)`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `OrderNotFound`; `UseFundMarketOrder` (comandă de piață: se finanțează cu `fundMarketOrder`); `OrderNotCreated`; `ZeroReference`; `FeeCodeNotActive` (din router); orice eroare a `EDSD` (de exemplu pauză, lipsa `CONTROLLER_ROLE`, `RecipientNotParticipant(furnizor)` cât timp USDvf e închis și furnizorul nu e admis).
- **Ce evenimente emite:** `OrderFunded(orderId, totalValue, paymentRef)`; `OrderFeeTermsFixed(orderId, rateBps, cumulativeCapBps)`; plus, din `EDSD`, câte un `LockedMint` și `Transfer` pe etapă.
- **De reținut:** Cât timp USDvf e închis (D-30), furnizorul trebuie admis de administratorul `EDSD` **înainte** de finanțare; altfel totul se anulează și nu se emite nimic. Comanda rămâne `CREATED`: se finanțează după admitere sau operatorul o anulează. Finanțarea e integrală, într-un singur pas (D-9); nu există finanțare parțială. Termenii de taxă sunt **înghețați** aici: o schimbare ulterioară în `FeeRouter` nu atinge comanda. Faptul că banii cumpărătorului au sosit este declarația operatorului.

#### `setFrozen(orderId, milestoneId, frozen, reason)`
- **Cine o poate apela:** `OPERATOR_ROLE`. **Funcționează și în pauză.**
- **Ce face:** îngheață sau dezgheață o etapă `PENDING` a unei comenzi `CREATED` sau `FUNDED`. Nu mută bani.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `OrderNotFound`; `MilestoneNotFound`; `OrderNotOpen`; `MilestoneNotPending`.
- **Ce evenimente emite:** `MilestoneFrozen(orderId, milestoneId, frozen, reason)`.
- **De reținut:** O etapă înghețată nu poate fi decontată (`settle` o respinge cu `E_MILESTONE_FROZEN`). Înghețarea e manuală: revocarea unei înregistrări PoV nu îngheață nimic automat (D-10, păstrat de D-31). Etapele deschise ale comenzilor care au o etapă decontată pe o înregistrare revocată sunt listate de instrumentul de operare `revoked-settlements` și de verificările săptămânale (punctul 6b); `revoked-settlements --freeze-plan` pregătește apelurile `setFrozen`.

#### `cancelMilestone(orderId, milestoneId, refundRef)`
- **Cine o poate apela:** `OPERATOR_ROLE`. **Funcționează și în pauză.**
- **Ce face, pas cu pas:**
  1. Comanda trebuie să fie `FUNDED`; etapa `PENDING`; `refundRef` nenul.
  2. Marchează etapa `CANCELLED`, scade numărul de etape deschise.
  3. Dacă era ultima etapă deschisă: comanda devine `COMPLETED` (dacă măcar o etapă a fost decontată) sau `CANCELLED` (dacă niciuna).
  4. Citește starea lock-ului în `EDSD`: dacă e deja `RECLAIMED` (ars de administrator cu `reclaimFor`), nu mai arde nimic; altfel cere `EDSD.reclaim(lockId, refundRef)`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `OrderNotFound`; `MilestoneNotFound`; `OrderNotFunded`; `MilestoneNotPending`; `ZeroReference`; erorile `EDSD` (de exemplu `LockNotLocked`, lipsa rolului).
- **Ce evenimente emite:** `MilestoneCancelled(orderId, milestoneId, amount, refundRef)`; eventual `OrderCompleted(orderId)` sau `OrderCancelled(orderId, refundRef)`; din `EDSD`, `Reclaimed` și `Transfer` (dacă s-a ars).
- **De reținut:** USDvf blocați ai etapei sunt arși; rambursarea se face în afara lanțului. O etapă înghețată poate fi anulată. La o comandă de piață se arde tot lock-ul, inclusiv părțile alocate; alocările `OFFERED` și `ACCEPTED` ale etapei apar apoi `VOID` în `getAllocations` (fără eveniment propriu).

#### `cancelOrder(orderId, refundRef)`
- **Cine o poate apela:** `OPERATOR_ROLE`. **Funcționează și în pauză.**
- **Ce face, pas cu pas:**
  1. Comanda trebuie să fie `CREATED` sau `FUNDED`.
  2. O marchează `CANCELLED`.
  3. Dacă era `FUNDED`: cere `refundRef` nenul; pune etapele deschise la zero; pentru fiecare etapă `PENDING`, o marchează `CANCELLED` și arde lock-ul (sau îl sare dacă `EDSD` îl raportează deja `RECLAIMED`).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `OrderNotFound`; `OrderNotOpen`; `ZeroReference` (doar pentru o comandă finanțată); erorile `EDSD`.
- **Ce evenimente emite:** pentru o comandă finanțată, câte un `MilestoneCancelled` pe etapă anulată; la final `OrderCancelled(orderId, refundRef)`.
- **De reținut:** Etapele deja decontate rămân decontate; comanda ajunge totuși `CANCELLED`, chiar dacă unele etape au fost plătite. Pentru o comandă doar creată, `refundRef` poate fi zero. La o comandă de piață bucla trece prin toate intrările (până la 128, cele `REPLACED` sunt sărite); costul crește cu numărul de etape, de aceea SDK-ul trimite apelul cu o limită de gaz explicită (vezi `createMarketOrder`).

#### `setTreasury(treasury)` / `setBurnReserve(burnReserve)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face:** schimbă destinatarul jumătății de taxă pentru trezorerie, respectiv pentru rezerva de ardere.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroAddress`; `InvalidRecipient` pentru o adresă care n-ar putea muta niciodată USDvf primiți: contractul `EDSD`, chiar `TradeSettlement` sau un predeploy OP Stack (0x4200…0000–0x4200…07ff; aceleași adrese pe care `createOrder` le refuză ca furnizor).
- **Ce evenimente emite:** `TreasurySet(treasury)` / `BurnReserveSet(burnReserve)`.
- **De reținut:** Efect imediat pentru toate decontările următoare, ale comenzilor vechi și noi. Dacă noua adresă este furnizorul unei comenzi deschise, `settle` pentru acel furnizor eșuează (`FeeRecipientIsHolder` din `EDSD`) până la o nouă schimbare; anularea nu e afectată. Dincolo de adresele de mai sus, contractul nu poate ști dacă destinatarul poate muta USDvf: alegerea rămâne a administratorului.

#### `pause()` / `unpause()`
- **Cine o poate apela:** `pause` — `PAUSER_ROLE`; `unpause` — `DEFAULT_ADMIN_ROLE`.
- **Ce face:** în pauză eșuează `createOrder`, `fundOrder` și `settle` (cu `EnforcedPause`), iar pentru comenzile de piață `createMarketOrder`, `fundMarketOrder`, `allocate`, `acceptAllocation` și `amendMilestones`. Rămân posibile `cancelMilestone`, `cancelOrder`, `setFrozen`, `revokeAllocation` (reduce ce se va mișca), setările administratorului (inclusiv `setMaxAdvanceBps`, `setArbitrationSchema`), rolurile, citirile.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `ExpectedPause`.
- **Ce evenimente emite:** `Paused` / `Unpaused`.

#### `settle(orderId, milestoneId, povHash, factHash, attestations[])` → `(settled, outcome, receiptId)`
- **Cine o poate apela:** oricine; doar fără pauză; protejată împotriva reintrării.
- **Ce face, pas cu pas:**
  1. Comanda și etapa trebuie să existe; comanda nu poate fi `CANCELLED`; etapa trebuie să fie `PENDING` (altfel eroare; o etapă `REPLACED` dă tot `MilestoneNotPending`).
  2. **Respingeri fără eroare** (întoarce `settled = false` și emite `SettlementRejected`, etapa rămâne `PENDING`), în această ordine:
     - comanda nu e `FUNDED` → `FAIL_PENDING_FUNDS`, `E_ORDER_NOT_FUNDED`;
     - etapa e înghețată și nu e pe calea arbitrului (vezi mai jos) → `FAIL_REVOKED`, `E_MILESTONE_FROZEN`;
     - `EDSD` raportează lock-ul `RECLAIMED` → `FAIL_PENDING_FUNDS`, `E_LOCK_RECLAIMED`;
     - comandă de piață, etapă neînghețată: organizațiile atestatorilor (citite cu `PoVRegistry.getAttestor(appId, atestator).orgId`) nu sunt exact organizația clientului și organizația independentă a etapei, câte o atestare fiecare, în orice ordine (la o etapă de avans: exact o atestare, a clientului) → `FAIL_SIG`, `E_APPROVER_MISMATCH`. Un atestator necunoscut are organizația 0, care nu se potrivește cu nimic; atestarea arbitrului pe o etapă neînghețată ajunge tot aici;
     - comandă de piață: un subfurnizor cu alocare `ACCEPTED` nu poate primi USDvf (nu e participant cât timp USDvf e închis) → `FAIL_PENDING_FUNDS`, `E_SUBSUPPLIER_NOT_PARTICIPANT`.
     Toate aceste verificări se fac înainte de poartă, deci dovada nu se consumă și niciun contor de atestator nu se mișcă.
     **Calea arbitrului** (doar comenzi de piață, decizia D-41): o etapă înghețată trece mai departe numai dacă `arbiterOrg` al comenzii e nenul, `arbitrationSchemaId` e nenul și apelul are exact o atestare, a cărei organizație e `arbiterOrg`. Atunci cererea se construiește sub `arbitrationSchemaId` (nu sub schema etapei), iar verificarea arbitrului ține locul verificării client/independent; restul (lock recuperat, subfurnizori, poartă, plata alocărilor `ACCEPTED`) e neschimbat. Indicatorul `frozen` rămâne setat după o decontare pe această cale. Comenzile obișnuite nu au calea arbitrului.
  3. Construiește singur cererea PoV: `appId` propriu, `subject = subjectOf(orderId, milestoneId)`, schema etapei (pe calea arbitrului, `arbitrationSchemaId`), plus cele două hash-uri primite. Cere `PoVGate.verify`.
  4. Dacă rezultatul nu e PASS → întoarce `false` cu rezultatul și motivul porții, emite `SettlementRejected`.
  5. Dacă e PASS dar fără id de înregistrare → eroare `GatePassWithoutRecord`.
  6. Calculează taxa cu `FeeRouter.computeFee`, pe termenii fixați la finanțare (tranșa, rata comenzii, plafonul tranșei, plafonul cumulat, totalul comenzii, taxele deja încasate). Verifică taxa ≤ tranșă și împărțirea corectă.
  7. Scrie toată starea proprie: id chitanță = `keccak256(chainid, adresa contractului, orderId, milestoneId, receiptCount+1)`; etapa `SETTLED` cu înregistrarea, chitanța, taxa, partea trezoreriei, momentul; indicatorul chitanței; taxele încasate ale comenzii; contoarele; comanda `COMPLETED` dacă nu mai e nicio etapă deschisă.
  8. Abia apoi cere `EDSD.release(lock, [treasury, burnReserve], [parteTrezorerie, parteArdere])` și verifică net-ul primit.

  **La o etapă de piață** pașii 6 și 8 diferă: (6) taxa de eliberare este `CentMath.fee(tranșă, rata fixată la finanțare)` (rotunjită în sus de la jumătate de cent), limitată de ce mai permite plafonul cumulat al comenzii și de plafonul tranșei, ambele rotunjite în jos la cent, și împărțită cu `CentMath.split`; pentru fiecare alocare `ACCEPTED`, în ordinea indicilor, taxa de transfer este `min(CentMath.fee(sumă, transferFeeBps), ce mai permite plafonul cumulat de transfer, rotunjit în jos la cent)`, fără plafon pe tranșă, împărțită tot cu `CentMath.split` (jumătate din cenți, rotunjit în jos, la rezerva de ardere; restul, deci și un cent impar, la trezorerie); taxele de transfer se scriu pe etapă (`transferFee`) și pe comandă (`transferFeesCharged`); (8) un singur `EDSD.release` cu destinatarii `[treasury, burnReserve, fiecare subfurnizor ACCEPTED]`: trezoreria și rezerva primesc partea lor din taxa de eliberare plus părțile din taxele de transfer, fiecare subfurnizor alocarea minus taxa de transfer, iar furnizorului principal îi rămâne liber `tranșă − taxa de eliberare − Σ alocări ACCEPTED` (verificat cu `ReleaseMismatch`). Alocările încă `OFFERED` expiră (`AllocationLapsed`), suma lor rămâne la furnizorul principal.
- **Când refuză (erori):** `EnforcedPause`; `OrderNotFound`; `MilestoneNotFound`; `OrderIsCancelled`; `MilestoneNotPending`; erorile porții (`GatePaused`, `NotConsumer`, `TooManyAttestations` etc.); `GatePassWithoutRecord`; `InvalidFeeQuote`; `ReleaseMismatch`; erorile `EDSD` (`EnforcedPause`, `FeeRecipientIsHolder`, `LockNotLocked`, lipsa rolului; cât timp USDvf e închis, `RecipientNotParticipant` dacă trezoreria sau rezerva de ardere nu e participant și partea ei de taxă nu e zero).
- **Ce evenimente emite:** la respingere `SettlementRejected(orderId, milestoneId, outcome, reason)`; la succes `MilestoneSettled(orderId, milestoneId, receiptId, recordId, supplier, trancheGross, fee, netToSupplier)` și eventual `OrderCompleted(orderId)`; din `EDSD` `Transfer`-urile taxelor și `Released`; din poartă evenimentele ei. La o etapă de piață, înainte de `MilestoneSettled`: câte un `AllocationPaid(orderId, milestoneId, index, subSupplier, gross, fee, net)` pentru fiecare alocare `ACCEPTED` și câte un `AllocationLapsed(orderId, milestoneId, index, subSupplier, amount)` pentru fiecare alocare `OFFERED`; `fee` din `MilestoneSettled` și din chitanță este taxa de eliberare, iar `netToSupplier` este ce a rămas furnizorului principal; `Released.feeTotal` din token include și plățile către subfurnizori.
- **De reținut:** Tranzacția e atomică: dacă eliberarea în `EDSD` eșuează, se anulează tot, inclusiv înregistrarea PoV și faptul consumat. Exemplu din specificație: tranșă 20.000 USDvf, taxă 100 (50 trezorerie, 50 rezervă), furnizorul primește liber 19.900. Trei pauze independente pot opri o decontare: a contractului, a tokenului și a porții. Cât timp USDvf e închis, furnizorul nu trebuie să fie participant la decontare (net-ul nu se mișcă), dar trezoreria și rezerva de ardere trebuie; un furnizor scos din listă după finanțare își decontează etapele și poate răscumpăra net-ul.

#### `createMarketOrder(orderId, supplier, corridorId, totalValue, clientOrg, arbiterOrg, groupRef, milestones[])`
- **Cine o poate apela:** `OPERATOR_ROLE`; doar fără pauză. Cod în modul.
- **Ce face, pas cu pas:**
  1. Verificările lui `createOrder` pentru id, furnizor și total (`ZeroOrderId`, `OrderExists`, `ZeroAddress`, `SupplierIsFeeRecipient`, `SupplierNotAllowed`, `ZeroTotalValue`, `TotalValueTooLarge`); în plus `totalValue` în cenți întregi (1 cent = 10^4 unități de bază; altfel `NotWholeCents`); 1–64 de etape.
  2. `clientOrg` nenul (`ZeroOrg`). Un `arbiterOrg` nenul trebuie să difere de `clientOrg` și de organizația adresei furnizorului, atunci când acea adresă e atestator al aplicației de comerț (`ArbiterOrgNotDistinct(arbiterOrg)`); `arbiterOrg` zero înseamnă fără cale a arbitrului.
  3. Pentru fiecare etapă (`{milestoneId, amount, schemaId, independentOrg}`): id nenul și neduplicat; sumă > 0 (`ZeroTranche`), cel mult totalul, în cenți întregi; schemă activă, a acestei aplicații, globală; `independentOrg` diferit de `clientOrg` și, dacă e nenul, de `arbiterOrg` (`ApproverOrgsNotDistinct`); schema are exact 2 roluri cerute și `minAttestations` 2 când `independentOrg` e nenul, respectiv 1 și 1 la o etapă de avans (`SchemaApproverMismatch`). Ponderea salvată e informativă: ⌊sumă × 10000 / total⌋.
  4. Suma sumelor = exact `totalValue` (`AmountsNotTotal`); etapele de avans (`independentOrg` = 0) însumează cel mult `maxAdvanceBps × totalValue / 10000` (`AdvanceCapExceeded`), cu `maxAdvanceBps` copiat în comandă acum.
  5. Comanda e `CREATED`, marcată de piață.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; cele numite la pașii 1–4, plus `InvalidMilestoneCount`, `ZeroMilestoneId`, `DuplicateMilestone`, `SchemaNotActive`, `SchemaNotGlobal`. `NotWholeCents` vine din biblioteca `CentMath` și e în ABI-ul modulului, nu în al lui `TradeSettlement`: un decodor are nevoie de ambele ABI-uri.
- **Ce evenimente emite:** `OrderCreated`; `MarketOrderCreated(orderId, clientOrg, arbiterOrg, groupRef, maxAdvanceBps)`; câte un `MarketMilestoneSet(orderId, milestoneId, amount, schemaId, independentOrg)` pe etapă.
- **De reținut:** `groupRef` leagă mai multe comenzi ale aceluiași contract comercial (de exemplu peste 64 de loturi); e doar emis, nu salvat. Gaz (Hardhat): 343.256 pentru un lot, aproximativ 121.300 pe fiecare lot în plus (64 de loturi: 7.987.084). Estimarea nodului (`eth_estimateGas`) pentru 64 de loturi e de circa 24 milioane, peste plafonul de 16.777.216 (2^24) pe tranzacție impus de Hardhat, deși apelul folosește 8 milioane: tranzacțiile al căror gaz crește cu numărul de etape (`createMarketOrder`, `fundMarketOrder`, `cancelOrder` al unei comenzi de piață, `amendMilestones`) se trimit cu limită explicită; SDK 0.8.0 o calculează (`marketGasLimit`, cel mult `MARKET_GAS_LIMIT_CAP` = 16.000.000).

#### `fundMarketOrder(orderId, paymentRef, expectedReleaseRateBps, expectedTransferFeeBps)`
- **Cine o poate apela:** `OPERATOR_ROLE`; doar fără pauză; protejată împotriva reintrării.
- **Ce face:** ca `fundOrder` (un lock pe etapă în portofelul furnizorului, plafoanele pe tranșă fixate), cu două diferențe: termenii taxei de eliberare se citesc sub `FEE_MARKET_RELEASE` = `keccak256("MARKET_RELEASE_FEE")`, iar termenii taxei de transfer sub `FEE_TRANSFER` = `keccak256("TRANSFER_FEE")` se copiază în comandă. Rata de eliberare a routerului trebuie să fie `expectedReleaseRateBps`, iar rata de transfer `expectedTransferFeeBps`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `OrderNotFound`; `NotMarketOrder` (comandă obișnuită); `OrderNotCreated`; `ZeroReference`; `FeeCodeNotActive` (din router); `FeeTermsMismatch(feeCode, expectedRateBps, actualRateBps)`; erorile `EDSD` (ca la `fundOrder`).
- **Ce evenimente emite:** `OrderFunded`; `OrderFeeTermsFixed(orderId, rateBps, cumulativeCapBps)` (taxa de eliberare); `TransferFeeTermsFixed(orderId, transferFeeBps, transferFeeCapBps)`; din `EDSD` câte un `LockedMint` pe etapă.
- **De reținut:** Ambii termeni rămân neschimbați după finanțare (M-10). Scriptul de instalare setează `TRANSFER_FEE` la 100 bps cu plafon cumulat 100 bps și `MARKET_RELEASE_FEE` la 0 bps cu plafon 1 bps. Gaz (Hardhat): 298.446 pentru 2 loturi, circa 61.800 pe fiecare lot în plus (64 de loturi: 4.128.842).

#### `allocate(orderId, milestoneId, subSupplier, amount, accepted, ref)` → `index`
- **Cine o poate apela:** `OPERATOR_ROLE`; doar fără pauză. Cod în modul. Nu e protejată împotriva reintrării (cheamă doar funcții de citire ale altor contracte).
- **Ce face, pas cu pas:**
  1. Comandă de piață (`NotMarketOrder`) `FUNDED` (`OrderNotFunded`); etapă `PENDING` (poate fi înghețată; altfel `MilestoneNotFound` / `MilestoneNotPending`).
  2. Subfurnizorul nu e zero, furnizorul comenzii, trezoreria, rezerva de ardere, contractul `EDSD`, `TradeSettlement` sau un predeploy OP Stack (`SubSupplierNotAllowed`); e participant USDvf, dacă transferurile nu sunt deschise (`SubSupplierNotParticipant`).
  3. `0 < amount ≤ type(uint88).max` (`ZeroAmount`, `AllocationTooLarge`), în cenți întregi (`NotWholeCents`); `accepted = true` cere `ref` nenul (`ZeroReference`).
  4. Mai puțin de 16 alocări create până acum pe etapă, inclusiv cele revocate (`AllocationLimitReached`); subfurnizorul nu are deja o alocare `OFFERED` sau `ACCEPTED` pe etapă (`DuplicateSubSupplier`).
  5. Capacitate (M-1): `allocatedLive + amount ≤ tranșă − CentMath.fee(tranșă, rata de eliberare fixată la finanțare)` (`AllocationExceedsTranche(requested, available)`).
  6. Scrie alocarea la indicele următor (0–15), `OFFERED` sau `ACCEPTED`; crește `allocatedLive` și `allocationCount`. Nu se mișcă niciun USDvf.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; cele numite la pașii 1–5.
- **Ce evenimente emite:** `AllocationOffered(orderId, milestoneId, index, subSupplier, amount, accepted, ref)`.
- **De reținut:** Alocarea se numește prin `(orderId, milestoneId, index)`. Un singur nivel de subfurnizori (D-34): un subfurnizor nu devine furnizorul unei comenzi printr-o alocare. Gaz (Hardhat): 102.013 prima alocare, 87.205 următoarele.

#### `acceptAllocation(orderId, milestoneId, index, ref)`
- **Cine o poate apela:** `OPERATOR_ROLE`; doar fără pauză. Cod în modul.
- **Ce face:** `OFFERED` → `ACCEPTED`, cu referința consimțământului subfurnizorului. Etapa trebuie să fie `PENDING`.
- **Când refuză (erori):** `NotMarketOrder`; `OrderNotFound`; `MilestoneNotFound`; `MilestoneNotPending`; `ZeroReference`; `AllocationNotFound(milestoneId, index)`; `AllocationNotOffered(index, status)`.
- **Ce evenimente emite:** `AllocationAccepted(orderId, milestoneId, index, subSupplier, ref)`.
- **De reținut:** Contractul verifică doar că referința există, nu că subfurnizorul a consimțit: operatorul răspunde de consimțământ. Gaz: 45.994.

#### `revokeAllocation(orderId, milestoneId, index, reason, ref)`
- **Cine o poate apela:** `OPERATOR_ROLE`. **Funcționează și în pauză.** Cod în modul.
- **Ce face:** `OFFERED` → `REVOKED` cu orice motiv; `ACCEPTED` → `REVOKED` doar cu `SUB_SUPPLIER_CONSENT` sau `DISPUTE_DECISION` și `ref` nenul. Etapa trebuie să fie `PENDING` (poate fi înghețată). Suma revine furnizorului principal (`allocatedLive` scade).
- **Când refuză (erori):** `NotMarketOrder`; `OrderNotFound`; `MilestoneNotFound`; `MilestoneNotPending`; `AllocationNotFound`; `AllocationNotLive(index, status)`; `RevokeReasonNotAllowed(index, reason)` (alocare `ACCEPTED` cu `OFFER_WITHDRAWN`); `ZeroReference`.
- **Ce evenimente emite:** `AllocationRevoked(orderId, milestoneId, index, subSupplier, amount, reason, ref)`.
- **De reținut:** O alocare acceptată e „lipicioasă" (M-6): iese din `ACCEPTED` doar prin decontare (`PAID`), prin această funcție cu consimțământ sau decizie de dispută, sau prin anularea ori înlocuirea etapei (`VOID`). Gaz: 47.840.

#### `amendMilestones(orderId, replacement[], amendRef, topUpRef)`
- **Cine o poate apela:** `OPERATOR_ROLE`; doar fără pauză; protejată împotriva reintrării. Cod în modul. Decizia D-40: modificarea termenilor unei comenzi de piață.
- **Ce face, pas cu pas** (fiecare intrare `{milestoneId, amount, schemaId, independentOrg, frozen, allocations[]}`, fiecare alocare `{subSupplier, amount}`):
  1. Comandă de piață (`NotMarketOrder`, `OrderNotFound`) `FUNDED` (`OrderNotFunded`); `amendRef` nenul (`ZeroReference`); înlocuirea nu e goală (`NothingToAmend(orderId)`); intrările comenzii după modificare, inclusiv cele `REPLACED`, cel mult 128 (`TooManyMilestoneEntries(entries)`).
  2. Fiecare etapă `PENDING` (inclusiv cele înghețate) devine `REPLACED`; lock-ul ei se arde cu `refundRef = amendRef` (un lock deja ars de `reclaimFor` nu se arde a doua oară); câte un `MilestoneReplaced(orderId, milestoneId, amount, amendRef)`. Etapele `SETTLED` și `CANCELLED` nu sunt atinse. Etapele care nu sunt `REPLACED` după modificare: cel mult 64 (`InvalidMilestoneCount`).
  3. Etapele noi: aceleași verificări ca o etapă din `createMarketOrder` (id niciodată folosit în comandă, nici de etape înlocuite sau decontate — `DuplicateMilestone`; sumă > 0, în cenți întregi, cel mult 160 de biți — `TotalValueTooLarge`; schemă activă, globală, de forma potrivită; organizații distincte); pondere 0; plafonul taxei pe tranșă după treptele routerului; înghețată dacă `frozen` (atunci `MilestoneFrozen(orderId, milestoneId, true, "amendment")`); `MarketMilestoneSet`. Alocările ei se creează `ACCEPTED`, cu `ref = amendRef`, după regulile lui `allocate` (subfurnizor permis și care poate primi, fără duplicat pe etapă, cenți întregi, cel mult 16, Σ ≤ sumă − `CentMath.fee(sumă, rata de eliberare fixată la finanțare)`), fiecare cu `AllocationOffered(…, true, amendRef)`.
  4. Cu `oldRemaining` = Σ sumele înlocuite și `newRemaining` = Σ sumele noi: dacă `newRemaining > oldRemaining`, `topUpRef` trebuie să fie nenul (`TopUpRefRequired`); un `topUpRef` nenul la o scădere sau la sumă egală doar se înregistrează. `totalValue := totalValue − oldRemaining + newRemaining`; plafonul avansului se verifică din nou pe toate etapele care nu sunt `REPLACED` (inclusiv cele decontate sau anulate), cu `maxAdvanceBps` al comenzii (`AdvanceCapExceeded`).
  5. Abia după toate verificările se emit lock-urile noi în portofelul furnizorului, cu `paymentRef = amendRef` (`LockedMint`); ultimul eveniment este `MilestonesAmended(orderId, amendRef, topUpRef, oldRemaining, newRemaining, newTotalValue)`.
- **Când refuză (erori):** cele de mai sus, plus `AccessControlUnauthorizedAccount`, `EnforcedPause`, `ReentrancyGuardReentrantCall` și erorile alocărilor (`SubSupplierNotAllowed`, `SubSupplierNotParticipant`, `DuplicateSubSupplier`, `ZeroAmount`, `AllocationTooLarge`, `NotWholeCents`, `AllocationExceedsTranche`, `AllocationLimitReached`). Cât timp `EDSD` e în pauză, apelul eșuează în întregime (emite USDvf).
- **De reținut:** O scădere se rambursează în afara lanțului sub `amendRef`; o creștere este plata suplimentară a clientului sub `topUpRef`. Termenii de taxă fixați la finanțare rămân; plafoanele cumulate se măsoară față de noul total. O etapă `REPLACED` nu mai poate fi decontată, alocată, acceptată, revocată, înghețată sau anulată (`MilestoneNotPending`), iar alocările ei vii apar `VOID`. Un litigiu se poate împărți: etapa înghețată se înlocuiește cu două etape înghețate, una se decontează pe calea arbitrului, cealaltă se anulează. Gaz: vezi specificația, §7.6.

#### `setMaxAdvanceBps(bps)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`. Cod în modul.
- **Ce face:** cât pot însuma etapele de avans ale comenzilor de piață create de acum înainte, în puncte de bază din total. Comenzile existente își păstrează valoarea copiată la creare.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `AdvanceLimitTooHigh(bps)` peste `MAX_ADVANCE_BPS_LIMIT` = 5000.
- **Ce evenimente emite:** `MaxAdvanceBpsSet(bps)`.
- **De reținut:** O instalare pornește de la 0 (nicio etapă de avans permisă); scriptul de instalare setează 3000.

#### `setArbitrationSchema(schemaId)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`. Cod în modul.
- **Ce face:** schema deciziilor arbitrului pentru etapele înghețate ale comenzilor de piață. Acceptă 0 sau o schemă activă, globală, a aplicației de comerț, cu exact un rol cerut și `minAttestations` = 1.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `InvalidArbitrationSchema(schemaId)`.
- **Ce evenimente emite:** `ArbitrationSchemaSet(schemaId)`.
- **De reținut:** Valoarea e una singură pentru toate comenzile și se citește la decontare, nu se copiază în comenzi: 0 închide calea arbitrului pentru toate comenzile deodată, iar o schemă nouă se aplică imediat tuturor. Scriptul de instalare setează `MARKET_DISPUTE_V1` (rol `ARBITER`).

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `subjectOf(orderId, milestoneId)` | `keccak256(abi.encode(orderId, milestoneId))`: subiectul PoV și id-ul lock-ului din `EDSD`. |
| `getOrder(orderId)` | Furnizor, coridor, total, stare, taxe încasate, număr de etape, etape deschise, referința plății. Numărul etapelor decontate nu e întors (forma rămâne aceeași): se numără etapele din `getMilestoneIds` cu starea `SETTLED` în `getMilestone`. |
| `getMilestone(orderId, milestoneId)` | Pondere, schemă, stare, înghețată, tranșă, id înregistrare, id chitanță. |
| `getMilestoneIds(orderId)` | Lista id-urilor de etape, în ordinea creării. |
| `feeTermsOf(orderId)` | (fixat?, rată bps, plafon cumulat bps); fals și zero până la finanțare. |
| `trancheFeeCapOf(orderId, milestoneId)` | Plafonul taxei pe acea tranșă (USDvf, 6 zecimale), fixat la finanțare; zero înainte. |
| `getReceipt(receiptId)` | Chitanța reconstruită: înregistrare, comandă, etapă, coridor, `povHash` (citit din poartă), furnizor, tranșă brută, taxă, parte trezorerie, parte ardere, net către furnizor, moment. Zero pentru un id necunoscut. La o etapă de piață `fee` este taxa de eliberare, iar net-ul este `tranșă − taxă − Σ alocări plătite` (ce a rămas furnizorului principal). |
| `orderCount()` / `receiptCount()` | Numărul de comenzi create / de chitanțe emise. |
| `gate()`, `registry()`, `edsd()`, `feeRouter()`, `appId()` | Adresele și id-ul fixate la instalare. |
| `treasury()` / `burnReserve()` | Destinatarii actuali ai celor două jumătăți de taxă. |
| `MAX_MILESTONES` | 32. |
| `OPERATOR_ROLE` / `PAUSER_ROLE` | `keccak256("OPERATOR_ROLE")` / `keccak256("PAUSER_ROLE")`. |
| `paused()` | Dacă e în pauză. |
| `isMarketOrder(orderId)` | Dacă e comandă de piață. |
| `getMarketOrder(orderId)` | `{clientOrg, arbiterOrg, maxAdvanceBps, transferFeeBps, transferFeeCapBps, transferFeesCharged}`; totul zero pentru o comandă obișnuită; termenii de transfer zero până la finanțare. |
| `getMarketMilestone(orderId, milestoneId)` | `{independentOrg, allocatedLive, allocationCount, transferFee}`: organizația independentă (zero la avans), suma alocărilor `OFFERED` și `ACCEPTED`, alocările create vreodată (inclusiv revocate), taxa de transfer luată la decontare. |
| `getAllocations(orderId, milestoneId)` | Alocările etapei în ordinea indicilor, `{subSupplier, status, amount}`, cu starea derivată: `PAID` = `ACCEPTED` pe o etapă `SETTLED`; `LAPSED` = `OFFERED` pe o etapă `SETTLED`; `VOID` = `OFFERED` sau `ACCEPTED` pe o etapă `CANCELLED` sau `REPLACED`. Stocate sunt doar `OFFERED`, `ACCEPTED`, `REVOKED`. |
| `maxAdvanceBps()` / `arbitrationSchemaId()` | Parametrii globali ai comenzilor de piață. |
| `marketModule()` | Adresa modulului `TradeSettlementMarket`. |
| `FEE_MARKET_RELEASE()` / `FEE_TRANSFER()` | `keccak256("MARKET_RELEASE_FEE")` / `keccak256("TRANSFER_FEE")`. |
| `MAX_ALLOCATIONS_PER_MILESTONE` / `MAX_MARKET_MILESTONES` / `MAX_MILESTONE_ENTRIES` / `MAX_ADVANCE_BPS_LIMIT` | 16 / 64 (etape care nu sunt `REPLACED`) / 128 (intrări, inclusiv `REPLACED`) / 5000. |

### Evenimente

| Eveniment | Când apare |
|---|---|
| `OrderCreated` | La `createOrder`. |
| `OrderFunded` | La `fundOrder`. |
| `OrderFeeTermsFixed` | La `fundOrder`, imediat după `OrderFunded`: termenii de taxă ai comenzii, definitivi. |
| `MilestoneSettled` | La o decontare reușită. |
| `SettlementRejected` | La o decontare respinsă fără eroare. |
| `MilestoneFrozen` | La `setFrozen`. |
| `MilestoneCancelled` | La `cancelMilestone` și pentru fiecare etapă anulată de `cancelOrder`. |
| `OrderCancelled` | La `cancelOrder` sau la anularea ultimei etape deschise fără nicio etapă decontată. |
| `OrderCompleted` | Când nu mai rămâne nicio etapă deschisă și măcar una a fost decontată. |
| `TreasurySet` / `BurnReserveSet` | La instalare și la fiecare schimbare. |
| `Paused` / `Unpaused`, evenimentele de roluri | Vezi `PermanentAdmin`. |
| `MarketOrderCreated` | La `createMarketOrder`, după `OrderCreated`: organizațiile, `groupRef`, `maxAdvanceBps`. |
| `MarketMilestoneSet` | Pentru fiecare etapă, la `createMarketOrder` și la `amendMilestones`: suma, schema, organizația independentă. |
| `TransferFeeTermsFixed` | La `fundMarketOrder`, după `OrderFeeTermsFixed`: termenii taxei de transfer, definitivi. |
| `AllocationOffered` / `AllocationAccepted` / `AllocationRevoked` | La `allocate` (și la `amendMilestones`, cu `accepted = true`, `ref = amendRef`) / `acceptAllocation` / `revokeAllocation`. |
| `AllocationPaid` / `AllocationLapsed` | La decontarea unei etape de piață, înainte de `MilestoneSettled`, pentru fiecare alocare `ACCEPTED` / `OFFERED`. |
| `MilestoneReplaced` | La `amendMilestones`, pentru fiecare etapă înlocuită. |
| `MilestonesAmended` | Ultimul eveniment al lui `amendMilestones`: `amendRef`, `topUpRef`, `oldRemaining`, `newRemaining`, `newTotalValue`. |
| `MaxAdvanceBpsSet` / `ArbitrationSchemaSet` | La setarea parametrilor. |

Nu există eveniment pe alocare la anulare sau înlocuire: un indexator derivă starea `VOID` din `MilestoneCancelled` sau `MilestoneReplaced` al etapei.

### Limite și lucruri de știut
- **PASS înseamnă că atestatorii au semnat, nu că evenimentul e adevărat.** Încrederea în atestatori e descrisă în partea despre PoV.
- **Finanțarea se bazează pe cuvântul operatorului.** Nimic pe lanț nu dovedește că banii cumpărătorului au sosit.
- **Ce s-a plătit rămâne plătit.** Nu există recuperare pe lanț a USDvf eliberați (D-10).
- **Schema dezactivată după creare** blochează etapa până se rezolvă (o dezactivare nu se poate anula); operatorul o poate anula.
- **Verificarea furnizorului acoperă doar intervalul predeploy** OP Stack, `EDSD` și contractul însuși; o punte sau un contract de sistem la altă adresă nu e prins (limită acceptată).
- **Administratorul poate redirecționa taxele** viitoare oriunde (în afara adresei zero și a `EDSD`). Cât timp USDvf e închis, noua adresă trebuie să fie și participant USDvf; altfel fiecare decontare eșuează (atomic, fără nimic cheltuit) până când administratorul `EDSD` o admite.
- **Contractul nu s-a schimbat pentru circuitul închis (D-30).** `createOrder` nu verifică participarea furnizorului; verificarea o face tokenul la `fundOrder`. Instalarea admite trezoreria și `BurnReserve` înainte de predarea administrării.
- **Gaz.** Testele fixează plafoane de 670.000 gaz pentru o decontare cu o atestare și 757.000 cu două. O decontare de piață cu două atestări și subfurnizori care primesc prima dată: 627.176 fără alocări, 793.328 cu 3, 1.274.913 cu 16 (`test/settlement/MarketplaceGas.test.js`).
- **Fix după instalare:** poarta, registrul, tokenul, routerul de taxe, aplicația PoV, modulul de piață.
- **Comenzi de piață: operatorul răspunde de consimțăminte.** Contractul verifică prezența referințelor (`ref`, `amendRef`, `topUpRef`), nu că părțile au consimțit sau că clientul a plătit suplimentul.
- **Aprobările sunt legate de organizații, nu de chei.** O cheie rotită în registru sub același `orgId` aprobă în continuare comenzile deschise. Organizațiile le atribuie proprietarul aplicației; acesta ar putea admite o cheie proprie sub `orgId`-ul unui client sau al unui arbitru.
- **Un subfurnizor scos din participanți** blochează decontarea etapei (`E_SUBSUPPLIER_NOT_PARTICIPANT`) până e admis din nou sau alocarea e revocată cu `DISPUTE_DECISION`.
- **Calea arbitrului depinde de un parametru global.** `setArbitrationSchema(0)` o închide pentru toate comenzile deodată.
- **Sumele sunt publice.** Alocările, subfurnizorii și plățile lor se văd pe L2 (`getAllocations`, `AllocationPaid`).
- **Cenți întregi.** Toate sumele unei comenzi de piață sunt multipli de 10^4 unități de bază (M-12); `CentMath.fee` rotunjește în sus de la jumătate de cent (de exemplu 1% din 333.333,33 = 3.333,33; 1% din 0,50 = 0,01; 1% din 0,49 = 0,00). SDK-ul are aceleași funcții (`cents.ts`), testate pe aceiași vectori.
- **Nerulat pe niciun lanț.** Comenzile de piață au rulat doar în rețeaua Hardhat din proces; devnetul nu a fost reinstalat, iar demo-ul lui nu are un scenariu de piață.

### Invarianții comenzilor de piață (M-1…M-12)

Verificați după fiecare pas al unor secvențe aleatoare (`test/settlement/Marketplace.stateful.test.js`) și caz cu caz în celelalte fișiere `Marketplace.*`. *m* este o etapă a unei comenzi de piață *o*, *a* o alocare a lui *m*.

- **M-1 Capacitate.** Pentru orice *m* `PENDING`: suma alocărilor `OFFERED` și `ACCEPTED` = `allocatedLive(m)` ≤ `suma(m) − CentMath.fee(suma(m), rata de eliberare a lui o)`.
- **M-2 Un singur lock.** Fiecare etapă a unei comenzi finanțate are un lock sub `TradeSettlement`, exact de suma ei: `LOCKED` cât e `PENDING` (sau `RECLAIMED` după `reclaimFor`), `RELEASED` când e `SETTLED`, `RECLAIMED` când e `CANCELLED` sau `REPLACED`. Nu există alt lock al `TradeSettlement` pentru comandă.
- **M-3 Plată doar la decontare.** Soldul unui subfurnizor crește prin `TradeSettlement` doar în `settle(o, m)`, cu exact Σ (`a.amount − taxa de transfer(a)`) pentru alocările `ACCEPTED` atunci, în aceeași tranzacție cu eliberarea furnizorului principal.
- **M-4 Conservare.** La fiecare decontare de piață: `suma(m) = taxa de eliberare + Σ taxe de transfer + Σ net subfurnizori + net furnizor principal`, toți termenii ≥ 0.
- **M-5 Nicio plată prematură sau orfană.** Niciun subfurnizor nu primește nimic pentru o etapă `PENDING`, `CANCELLED` sau `REPLACED`.
- **M-6 Acceptat rămâne acceptat.** O alocare `ACCEPTED` iese din această stare doar prin decontare (`PAID`), prin `revokeAllocation` cu `SUB_SUPPLIER_CONSENT` sau `DISPUTE_DECISION` și referință nenulă, sau prin anularea ori înlocuirea etapei (`VOID`).
- **M-7 Valoare.** `totalValue(o)` = suma etapelor lui *o* care nu sunt `REPLACED`.
- **M-8 Aprobatori.** O etapă de piață se decontează doar dacă organizațiile atestărilor sunt exact {client, organizația independentă a etapei}, {client} la avans, sau {arbitru} când etapa e înghețată, sub `arbitrationSchemaId`.
- **M-9 Plafonul avansului.** Suma etapelor care nu sunt `REPLACED` cu `independentOrg = 0` ≤ `maxAdvanceBps(o) × totalValue(o) / 10000`.
- **M-10 Termeni ficși.** Rata și plafonul cumulat de eliberare, `transferFeeBps` și `transferFeeCapBps` nu se schimbă după `fundMarketOrder`.
- **M-11 Decontat e definitiv.** Nicio funcție nu schimbă o etapă `SETTLED`, chitanța ei sau alocările ei `PAID`.
- **M-12 Cenți întregi.** Orice sumă a unei comenzi de piață pe care `TradeSettlement` o stochează sau o mută (total, sume de etape, alocări, taxe și jumătățile lor, net-ul furnizorului principal, sumele arse sau emise la modificare, anulare, decontare) este multiplu de 10^4.

---

## `FeeRouter`
**Fișier:** `src/economics/FeeRouter.sol` (+ `src/interfaces/IFeeRouter.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Calculează taxa de protocol. Nu ține bani și nu ține evidența comenzilor: apelantul îi spune cât a plătit deja comanda. Conține ratele (global, pe cod de taxă, și eventual diferit pe coridor), plafoanele pe tranșă (constante) și regula fixă de împărțire 50% ardere / 50% trezorerie.

**Cum se leagă de restul.** Este citit de `TradeSettlement`: `FEE_MILESTONE` la instalare, `feeTerms` și `trancheCap` la `fundOrder`, `computeFee` la `settle`. `quote` e pentru previzualizări (interfețe, scripturi). Nu apelează niciun alt contract.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (multisig) | `setGlobalFee`, `setCorridorOverride`, `clearCorridorOverride` | Nu poate trece de 10% rată sau 10% plafon cumulat; nu poate elimina plafonul cumulat; nu poate schimba plafoanele pe tranșă sau împărțirea 50/50; nu poate atinge comenzile deja finanțate |
| Oricine | Toate citirile | — |

Nu există alte roluri și nici pauză.

**Ce ține minte (stare).**
- Pentru fiecare cod de taxă: configurația globală (rată bps, plafon cumulat bps, activ).
- Pentru fiecare (coridor, cod de taxă): o eventuală configurație specifică coridorului.
- La instalare: `FEE_MILESTONE` = 50 bps (0,50%) pe tranșă, plafon cumulat 150 bps (1,50%) din totalul comenzii.
- Scriptul de instalare mai setează, imediat după instalarea `TradeSettlement`, cele două coduri ale comenzilor de piață: `TRANSFER_FEE` = 100 bps cu plafon cumulat 100 bps și `MARKET_RELEASE_FEE` = 0 bps cu plafon 1 bps (`setGlobalFee` acceptă orice cod). Pentru comenzile de piață `TradeSettlement` citește de aici doar termenii (`feeTerms`) și treptele plafonului pe tranșă (`trancheCap`); sumele le calculează singur, în cenți întregi, fără `computeFee`.

**Aritmetica (`computeFee`).**
1. `fee = bază × rată / 10000`, rotunjit în jos.
2. Plafonul pe tranșă: `fee = min(fee, plafon tranșă)`.
3. Plafonul cumulat: comanda nu plătește în total mai mult decât `total comandă × plafon cumulat / 10000`; taxa e redusă la loc rămas. Un plafon zero înseamnă „niciun loc", nu „nelimitat".
4. Taxa nu depășește baza.
5. `burnShare = fee / 2` (în jos), `treasuryShare = fee − burnShare` (unitatea impară merge la trezorerie).

**Plafoanele pe tranșă (constante, USDvf):** tranșă ≤ 1.000.000 → maximum 5.000; tranșă ≤ 5.000.000 → maximum 25.000; peste → maximum 50.000. La rata implicită de 0,50%, primele două plafoane sunt atinse exact la 1M și 5M, iar al treilea abia peste 10M; deci la rata implicită contează practic doar pentru tranșe de peste 10 milioane. Tot la rata implicită, taxele unei comenzi însumează 0,50%, deci plafonul cumulat de 1,50% contează doar la o rată mai mare.

### Funcții care schimbă starea

#### `setGlobalFee(feeCode, rateBps, cumulativeCapBps)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:**
  1. Verifică rata ≤ 1000 bps și plafonul cumulat între 1 și 1000 bps.
  2. Scrie configurația globală a codului, marcată activă (creează codul dacă nu exista).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `RateTooHigh`; `InvalidCumulativeCap`.
- **Ce evenimente emite:** `GlobalFeeSet(feeCode, rateBps, cumulativeCapBps)`.
- **De reținut:** Efect imediat pentru `quote` și pentru comenzile finanțate de acum înainte; nu atinge comenzile deja finanțate. Nu există funcție de dezactivare a unui cod odată creat.

#### `setCorridorOverride(corridorId, feeCode, rateBps, cumulativeCapBps)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:**
  1. Codul de taxă trebuie să fie activ global.
  2. Aceleași limite ca la `setGlobalFee`.
  3. Scrie configurația specifică coridorului.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `FeeCodeNotActive`; `RateTooHigh`; `InvalidCumulativeCap`.
- **Ce evenimente emite:** `CorridorOverrideSet(corridorId, feeCode, rateBps, cumulativeCapBps)`.
- **De reținut:** O rată 0 înseamnă fără taxă în acel coridor.

#### `clearCorridorOverride(corridorId, feeCode)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face:** șterge configurația coridorului; coridorul revine la taxa globală.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`.
- **Ce evenimente emite:** `CorridorOverrideCleared(corridorId, feeCode)` (și dacă nu exista nimic de șters).

Plus funcțiile moștenite de administrare (vezi `PermanentAdmin`).

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `effectiveFee(corridorId, feeCode)` | Configurația în vigoare (a coridorului dacă există, altfel cea globală); nu dă eroare, `active` e fals pentru un cod necunoscut. |
| `feeTerms(corridorId, feeCode)` | (rată, plafon cumulat) în vigoare acum; eroare `FeeCodeNotActive` pentru un cod necunoscut. |
| `trancheCap(baseAmount)` | Plafonul taxei pentru o tranșă de acea mărime. |
| `computeFee(base, rate, trancheCap, cumulativeCap, orderTotal, feesSoFar)` | (taxă, parte trezorerie, parte ardere) pe termeni explicit dați; pură, nu validează argumentele. |
| `quote(corridorId, feeCode, base, orderTotal, feesSoFar)` | Același calcul, pe configurația actuală; eroare `FeeCodeNotActive` pentru un cod necunoscut. |
| `BURN_RATIO_BPS` | 5000 (jumătate). |
| `MAX_RATE_BPS` | 1000 (10%). |
| `MAX_CUMULATIVE_CAP_BPS` | 1000 (10% din comandă). |
| `FEE_MILESTONE` | `keccak256("MILESTONE_FEE")`. |
| `CAP_TIER1_THRESHOLD` / `CAP_TIER1_MAX` | 1.000.000 USDvf / 5.000 USDvf. |
| `CAP_TIER2_THRESHOLD` / `CAP_TIER2_MAX` | 5.000.000 USDvf / 25.000 USDvf. |
| `CAP_TIER3_MAX` | 50.000 USDvf. |

### Evenimente

| Eveniment | Când apare |
|---|---|
| `GlobalFeeSet` | La instalare (pentru `FEE_MILESTONE`) și la fiecare `setGlobalFee`. |
| `CorridorOverrideSet` | La `setCorridorOverride`. |
| `CorridorOverrideCleared` | La `clearCorridorOverride`. |
| Evenimentele de roluri și predare | Vezi `PermanentAdmin`. |

### Limite și lucruri de știut
- Schimbările de taxă au efect imediat, fără timelock, dar doar pentru comenzile finanțate după ele (reparația „money F4").
- Taxa e plătită în USDvf; arderea EDM nu se face aici, ci ulterior, prin `BurnReserve` (D-7).
- Împărțirea 50/50 și plafoanele pe tranșă sunt constante și nu pot fi schimbate.

---

## `BurnReserve` (și `EdmSink`)
**Fișier:** `src/economics/BurnReserve.sol` (+ `src/interfaces/IBurnReserve.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este rezerva de răscumpărare și ardere a EDM. Jumătatea de taxă destinată arderii ajunge aici, în USDvf. Un operator scoate periodic USDvf („buyback"), îi transformă în afara lanțului, cumpără EDM pe piață, aduce EDM pe L2 și îl distruge prin acest contract, care înregistrează câți USDvf a acoperit arderea și la ce preț. Contractul nu are oracol de preț; în schimb limitează paguba posibilă a unui operator necinstit prin patru limite setate de administrator. Arderea totală se oprește la 400 de milioane EDM.

**Cum se leagă de restul.**
- Primește USDvf de la `TradeSettlement` (prin `EDSD.release`, ca transfer simplu; adresa e `burnReserve` din `TradeSettlement`).
- Trimite USDvf operatorului (`openBuyback`) și îi trage înapoi (`cancelBuyback`, restul la închiderea care atinge plafonul) prin `EDSD`.
- Trage EDM de la operator și îl distruge: întâi încearcă `burn(uint256)` pe tokenul EDM (pe L2 acesta e `L2EDM`, care arde efectiv); dacă nu merge, mută EDM în `EdmSink`.
- La instalare își creează propriul `EdmSink`.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (multisig) | Acordă/retrage `OPERATOR_ROLE`, `PAUSER_ROLE`; setează limitele (`setMaxBuybackAmount`, `setBuybackWindow`, `setPeriodLimit`, `setMinEdmPerEdsd`); `unpause`; `sweepAfterCap` | Nu poate scoate USDvf înainte de atingerea plafonului de ardere; nu poate declara pierdut un buyback |
| `OPERATOR_ROLE` | `openBuyback`, `closeBuyback`, `cancelBuyback` | Nu poate depăși limitele; nu poate închide sub prețul-limită |
| `PAUSER_ROLE` | `pause` (oprește doar `openBuyback`) | Nu poate relua |
| Oricine | `burnStray`, citirile | — |

**Ce ține minte (stare).**
- Fix: adresa USDvf (`edsd`), a EDM (`edm`), a sink-ului (`sink`).
- Limitele: `maxBuybackAmount`, `buybackWindow`, `periodCap`, `periodLength`, `minEdmPerEdsd` (zero la instalare).
- Fiecare buyback: stare (`NONE`, `OPEN`, `CLOSED`, `CANCELLED`), portofelul destinatar, momentul deschiderii, termenul (`dueAt`), momentul rezolvării, USDvf scoși, EDM declarați cumpărați, EDM arși, prețul implicit, referința deschiderii, referința închiderii/motivul anulării, USDvf acoperiți.
- Lista buyback-urilor deschise.
- Totaluri USDvf: retrași, acoperiți, returnați, mutați la trezorerie. Totaluri EDM: arși, mutați în sink, arși „rătăciți" (stray).

**Constante:** `BURN_CAP` = 400.000.000 EDM (500M ofertă − 100M prag); `MAX_OPEN_BUYBACKS` = 8; `MIN_BUYBACK_WINDOW` = 1 oră; `MAX_BUYBACK_WINDOW` = 90 de zile; `MIN_PERIOD` = 1 oră; `MAX_PERIOD` = 365 de zile; `MAX_BUYBACKS_PER_PERIOD` = 64; `EDSD_UNIT` = 1.000.000 (un USDvf întreg); `PRICE_SCALE` = 1e18.

**Limitele asupra operatorului.**
- **Prețul-limită** (`minEdmPerEdsd`): cel puțin atâtea unități de bază EDM pe un USDvf întreg scos. Exemplu: EDM poate costa cel mult 0,25 USDvf → cel puțin 4 EDM pe USDvf → `4e18`. Pentru un buyback de 10.000 USDvf, închiderea trebuie să declare și să ardă cel puțin 40.000 EDM. Până la setare nu se poate deschide niciun buyback.
- **Plafonul pe perioadă** (`periodCap`, `periodLength`): USDvf scoși de toate buyback-urile deschise în ultimele `periodLength` secunde nu pot depăși `periodCap`. Un buyback contează de la deschidere, indiferent dacă a fost închis sau anulat, deci anularea și redeschiderea nu „resetează" nimic.
- **Mărimea unui buyback:** cel mult `maxBuybackAmount` (≤ `periodCap`), cel puțin `ceil(periodCap / 64)`.
- **Suma în afara rezervei:** USDvf ai buyback-urilor deschise plus cel nou ≤ `periodCap`, la fiecare deschidere.
- **Termenul** (`buybackWindow`, ≤ `periodLength`): cât timp un buyback e întârziat, nu se mai poate deschide nimic.
- **Cel mult 8 deschise simultan**, cel mult 64 deschise pe perioadă.

### Funcții care schimbă starea

#### Constructorul `BurnReserve(edsd, edm, admin, adminDelay, maxBuybackAmount, buybackWindow, periodCap, periodLength)`
- Verifică: adrese nenule, diferite între ele, ambele contracte; USDvf cu 6 zecimale, EDM cu 18. Creează `EdmSink`. Setează limitele cu aceleași reguli ca setterii (`periodCap` > 0, perioadă 1 oră–365 zile, `maxBuybackAmount` > 0 și ≤ `periodCap`, fereastra 1 oră–90 zile și ≤ perioada).
- Erori: `ZeroAddress`, `InvalidRecipient` (EDM = USDvf), `NotAContract`, `WrongDecimals`, `ZeroAmount`, `InvalidPeriod`, `MaxBuybackAbovePeriodCap`, `InvalidBuybackWindow`, `WindowLongerThanPeriod`, plus cele din `PermanentAdmin`.
- Emite `PeriodLimitSet`, `MaxBuybackAmountSet`, `BuybackWindowSet`.

#### `openBuyback(edsdAmount, to, ref)` → `id`
- **Cine o poate apela:** `OPERATOR_ROLE`; doar fără pauză (a rezervei și, implicit, a tokenului USDvf).
- **Ce face, pas cu pas** (verificările în ordinea din cod):
  1. Sumă > 0; `to` nenul, diferit de rezervă și de contractul USDvf; `ref` nenul.
  2. Plafonul de ardere nu e atins; prețul-limită e setat.
  3. Suma ≤ `maxBuybackAmount` și ≥ `minBuybackAmount()`.
  4. Niciun buyback nu e întârziat.
  5. Mai puțin de 8 deschise; mai puțin de 64 deschise în perioadă; suma pe perioadă plus cea nouă ≤ `periodCap`; suma în afara rezervei plus cea nouă ≤ `periodCap`; rezerva are destui USDvf.
  6. Scrie buyback-ul `OPEN` cu termenul `dueAt = acum + buybackWindow`; îl adaugă la cele deschise; crește totalul retras.
  7. Trimite USDvf la `to`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `ZeroAmount`; `ZeroAddress`; `InvalidRecipient`; `ZeroReference`; `BurnCapReached`; `PriceBoundNotSet`; `BuybackTooLarge`; `BuybackTooSmall`; `BuybackOverdue(id)`; `TooManyOpenBuybacks`; `TooManyBuybacksInPeriod`; `PeriodCapExceeded`; `OutstandingAboveCap`; `InsufficientReserve`; erorile transferului USDvf (de exemplu `EnforcedPause` din `EDSD`, sau `RecipientNotParticipant(to)` cât timp USDvf e închis și `to` nu e participant).
- **Ce evenimente emite:** `BuybackOpened(id, operator, to, edsdAmount, ref, dueAt)`; `Transfer` din `EDSD`.
- **De reținut:** `to` este portofelul de ieșire (off-ramp, „desk-ul") care va răscumpăra USDvf la EDMA. **Cât timp USDvf e închis (D-30), desk-ul trebuie să fie participant**, admis de administratorul `EDSD` înainte de primul buyback către el; altfel eroarea tokenului trece prin rezervă, totul se anulează și nu pleacă nimic. În modul închis, desk-ul răscumpără USDvf primiți (`EDSD.requestRedemption`, plata în dolari în afara lanțului), cumpără EDM, iar operatorul închide buyback-ul ca de obicei. S-a ales această cale, nu „fără buyback cât timp e închis", pentru că nu cere nicio schimbare în `BurnReserve` (nicio suprafață nouă de audit) și păstrează arderea.

#### `closeBuyback(id, edmAmount, purchaseRef)` → `edmBurned`
- **Cine o poate apela:** `OPERATOR_ROLE`. Nu e afectată de pauza rezervei; e permisă și după termen.
- **Ce face, pas cu pas:**
  1. Buyback-ul trebuie să existe și să fie `OPEN`; `edmAmount` > 0; `purchaseRef` nenul; mai e loc sub plafonul de ardere.
  2. Verifică prețul-limită: `edmAmount ≥ minEdmFor(edsdAmount)` (rotunjit în sus).
  3. Normal: arde tot `edmAmount` și acoperă toți USDvf. Dacă `edmAmount` depășește locul rămas sub plafon: arde doar cât încape, acoperă USDvf proporțional (rotunjit în jos), iar restul de USDvf trebuie returnat în același apel.
  4. Calculează prețul implicit: `edsdAmount × 1e30 / edmAmount` (USDvf pe 1 EDM, scalat 1e18); notează dacă e întârziat.
  5. Marchează buyback-ul `CLOSED`, scoate-l din lista deschiselor, actualizează totalurile.
  6. Trage exact EDM-ul ce va fi ars de la apelant (cu `transferFrom`) și verifică că soldul a crescut exact cu atât.
  7. Distruge EDM-ul: încearcă `burn(uint256)` pe token; arderea contează doar dacă soldul rezervei **și** oferta totală a tokenului au scăzut exact cu suma. Dacă tokenii sunt neatinși, îi mută în sink. Orice altă situație → eroare.
  8. Dacă s-a atins plafonul, emite evenimentul de prag; dacă există rest de USDvf, îl trage înapoi de la apelant.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `UnknownBuyback`; `BuybackNotOpen`; `ZeroAmount`; `ZeroReference`; `BurnCapReached`; `PriceAboveBound`; `TransferMismatch`; `BurnInconsistent`; erorile transferurilor (lipsa aprobării EDM sau, pentru rest, USDvf; pauza USDvf când există rest).
- **Ce evenimente emite:** `BuybackClosed(id, operator, edsdCovered, edmBought, edmBurned, priceE18, purchaseRef, destroyedInSupply, late)`; eventual `SupplyFloorReached(id, edmBurned, edmLeft, BURN_CAP)` și `BuybackRemainderReturned(id, operator, edsdReturned)`; evenimentele tokenului EDM (`Transfer`, iar pentru `L2EDM` și `PermanentBurn`).
- **De reținut:** Operatorul trebuie să fi aprobat rezerva pentru EDM (și, la închiderea finală, pentru restul de USDvf). Prețul declarat nu e verificat de nimic altceva decât de limita administratorului. Un `edmAmount` mai mare decât minimul e permis (preț mai bun).

#### `cancelBuyback(id, reason)`
- **Cine o poate apela:** `OPERATOR_ROLE`. Nu e afectată de pauza rezervei; e permisă după termen. Eșuează cât timp USDvf e în pauză.
- **Ce face, pas cu pas:**
  1. Buyback-ul trebuie să fie `OPEN`; `reason` nenul.
  2. Îl marchează `CANCELLED`, notează momentul și motivul, îl scoate din listă, crește totalul returnat.
  3. Trage înapoi de la apelant **toată** suma de USDvf și verifică sosirea exactă.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `UnknownBuyback`; `BuybackNotOpen`; `ZeroReference`; `TransferMismatch`; erorile transferului USDvf (aprobare, sold, pauză).
- **Ce evenimente emite:** `BuybackCancelled(id, operator, edsdAmount, reason, late)`; `Transfer` din `EDSD`.
- **De reținut:** Nu există anulare parțială. USDvf trimiși înapoi printr-un transfer simplu nu închid buyback-ul; ar conta ca primire nouă. Cât timp USDvf e închis: preluarea merge în rezervă, care e participant, deci funcționează și după ce desk-ul a fost scos din listă; dar dacă operatorul trebuie întâi să primească USDvf de la desk, operatorul însuși trebuie să fie participant. La fel pentru restul întors de închiderea care atinge plafonul.

#### `burnStray()` → `edmBurned`
- **Cine o poate apela:** oricine, cu sau fără pauză.
- **Ce face, pas cu pas:**
  1. Ia tot soldul EDM al rezervei (în afara unei închideri, orice EDM de aici e „rătăcit").
  2. Arde cel mult cât mai încape sub plafon, pe aceeași cale ca la închidere (ardere reală sau sink).
  3. Crește `totalEdmBurned` și `totalEdmBurnedStray`.
- **Când refuză (erori):** `NothingToBurn`; `BurnCapReached`; `BurnInconsistent`.
- **Ce evenimente emite:** `StrayBurned(caller, edmBurned, destroyedInSupply)`; eventual `SupplyFloorReached(0, …)`.
- **De reținut:** Nu acoperă niciun USDvf. Ce nu mai încape sub plafon rămâne în rezervă pentru totdeauna.

#### `pause()` / `unpause()`
- **Cine o poate apela:** `pause` — `PAUSER_ROLE`; `unpause` — `DEFAULT_ADMIN_ROLE`.
- **Ce face:** oprește/repornește doar `openBuyback`. Închiderea, anularea, `burnStray`, `sweepAfterCap` rămân disponibile, ca banii să nu rămână blocați în afară.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `ExpectedPause`.
- **Ce evenimente emite:** `Paused` / `Unpaused`.

#### `setMaxBuybackAmount(newMax)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face:** setează suma maximă a unui buyback.
- **Când refuză (erori):** `ZeroAmount`; `MaxBuybackAbovePeriodCap` (peste `periodCap`).
- **Ce evenimente emite:** `MaxBuybackAmountSet(previous, current)`.
- **De reținut:** Nu se verifică față de minimul unui buyback: un maxim sub `minBuybackAmount()` închide rezerva. Buyback-urile deschise nu sunt afectate.

#### `setBuybackWindow(newWindow)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face:** setează termenul pentru buyback-urile deschise de acum înainte.
- **Când refuză (erori):** `InvalidBuybackWindow` (sub 1 oră sau peste 90 de zile); `WindowLongerThanPeriod`.
- **Ce evenimente emite:** `BuybackWindowSet(previous, current)`.
- **De reținut:** Termenul unui buyback deja deschis nu se mută.

#### `setPeriodLimit(newCap, newLength)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face:** setează plafonul și lungimea perioadei.
- **Când refuză (erori):** `ZeroAmount`; `InvalidPeriod` (sub 1 oră sau peste 365 de zile); `MaxBuybackAbovePeriodCap` (noul plafon sub `maxBuybackAmount`); `WindowLongerThanPeriod` (noua perioadă sub `buybackWindow`).
- **Ce evenimente emite:** `PeriodLimitSet(previousCap, previousLength, currentCap, currentLength)`.
- **De reținut:** Se aplică imediat și „privește înapoi": buyback-urile deja deschise contează la noua limită. Coborârea plafonului sub ce e deja afară nu aduce nimic înapoi, doar oprește deschiderile noi.

#### `setMinEdmPerEdsd(newMin)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face:** setează prețul-limită.
- **Când refuză (erori):** `ZeroAmount` (limita nu mai poate fi scoasă după ce a fost setată).
- **Ce evenimente emite:** `MinEdmPerEdsdSet(previous, current)`.
- **De reținut:** Se aplică la orice închidere de acum înainte, inclusiv la buyback-urile deja deschise. Trebuie apelată după instalare, altfel rezerva nu funcționează.

#### `sweepAfterCap(treasury)` → `amount`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`. Nu e afectată de pauza rezervei; eșuează dacă USDvf e în pauză.
- **Ce face:** după ce s-au ars 400M EDM, mută toți USDvf din rezervă la adresa dată.
- **Când refuză (erori):** `ZeroAddress`; `InvalidRecipient` (rezerva sau contractul USDvf); `BurnCapNotReached`; `NothingToSweep`; `RecipientNotParticipant(treasury)` din `EDSD` cât timp USDvf e închis și adresa nu e participant.
- **Ce evenimente emite:** `SweptAfterCap(treasury, amount)`; `Transfer`.
- **De reținut:** Cât timp USDvf e închis, adresa trebuie să fie participant (trezoreria instalării este).

Plus funcțiile moștenite de administrare (vezi `PermanentAdmin`).

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `totalEdsdReceived()` | Tot ce a intrat vreodată ca USDvf, fără banii proprii întorși: nici returul unui buyback anulat, nici restul neacoperit întors de închiderea care atinge `BURN_CAP` (ambele sunt în `totalEdsdReturned`). Calculat ca sold + retras − returnat + mutat la trezorerie. |
| `totalEdsdWithdrawn()` | Tot ce a ieșit prin `openBuyback`, inclusiv anulate ulterior. |
| `totalEdsdCovered()` | USDvf acoperiți de arderi (buyback-uri închise). |
| `totalEdsdReturned()` | USDvf întorși: buyback-uri anulate plus restul închiderii finale. |
| `totalEdsdSwept()` | USDvf mutați la trezorerie după plafon. |
| `edsdOutstanding()` | USDvf ai buyback-urilor deschise (în afara rezervei, neacoperiți). |
| `edsdOverdue()` | Partea întârziată din cei de mai sus. |
| `withdrawnInPeriod()` / `openedInPeriod()` | USDvf / număr de buyback-uri deschise în ultima perioadă. |
| `periodAllowance()` | Cât ar mai putea lua un `openBuyback` acum după regulile de perioadă (zero dacă sub minimul unui buyback); nu ține cont de pauză, preț, întârzieri, maxim, sold. |
| `minBuybackAmount()` | `ceil(periodCap / 64)`. |
| `minEdmFor(edsdAmount)` | EDM minim cerut la închidere, rotunjit în sus. |
| `impliedPrice(edsd, edm)` | `edsd × 1e30 / edm` (USDvf pe 1 EDM, scalat 1e18); eroare dacă `edm` e zero. |
| `totalEdmBurned()` | EDM distruși prin rezervă (închideri + rătăciți), ≤ `BURN_CAP`. |
| `totalEdmBurnedStray()` / `totalEdmSunk()` / `totalEdmDestroyedInSupply()` | Partea din rătăciți / partea mutată în sink / partea scoasă efectiv din ofertă. |
| `remainingBurnCapacity()` / `burnCapReached()` | Cât mai poate fi ars / dacă s-a atins plafonul. |
| `burnedBalance()` | EDM aflat în sink. |
| `getBuyback(id)` | Fișa buyback-ului; eroare `UnknownBuyback` pentru un id neemis. |
| `buybackCount()` / `openBuybacks()` | Numărul total / id-urile celor deschise. |
| `isOverdue(id)` / `overdueBuybacks()` | Dacă un buyback e întârziat / id-urile întârziate. |
| `maxBuybackAmount()`, `buybackWindow()`, `periodCap()`, `periodLength()`, `minEdmPerEdsd()` | Limitele actuale. |
| `edsd()`, `edm()`, `sink()` | Adresele fixate. |
| Constantele | `BURN_CAP` = 400.000.000e18; `MAX_OPEN_BUYBACKS` = 8; `MAX_BUYBACKS_PER_PERIOD` = 64; `MIN_BUYBACK_WINDOW` = 3600; `MAX_BUYBACK_WINDOW` = 7.776.000 (90 zile); `MIN_PERIOD` = 3600; `MAX_PERIOD` = 31.536.000 (365 zile); `EDSD_UNIT` = 1e6; `PRICE_SCALE` = 1e18; `OPERATOR_ROLE`, `PAUSER_ROLE`. |
| `paused()` | Dacă deschiderile sunt oprite. |

**`EdmSink` (contract mic, creat de rezervă).** Are un singur câmp, `token` (EDM), și o singură funcție, `balance()`, care întoarce EDM deținut. Nu are proprietar, nicio funcție care scrie, nicio funcție de primire: nu poate aproba, transfera sau arde nimic. Ce ajunge acolo e scos din circulație. Cu `L2EDM` ca EDM, sink-ul rămâne gol, pentru că arderea reală funcționează.

### Evenimente

| Eveniment | Când apare |
|---|---|
| `BuybackOpened` | La `openBuyback`. |
| `BuybackClosed` | La `closeBuyback`. |
| `BuybackCancelled` | La `cancelBuyback`. |
| `BuybackRemainderReturned` | La închiderea care atinge plafonul și are rest de USDvf. |
| `SupplyFloorReached` | Când totalul ars atinge `BURN_CAP` (id 0 dacă prin `burnStray`). |
| `StrayBurned` | La `burnStray`. |
| `MaxBuybackAmountSet`, `BuybackWindowSet`, `PeriodLimitSet`, `MinEdmPerEdsdSet` | La instalare și la schimbarea limitelor. |
| `SweptAfterCap` | La `sweepAfterCap`. |
| `Paused` / `Unpaused`, evenimentele de roluri | Vezi `PermanentAdmin`. |

### Limite și lucruri de știut
- **Încrederea în operator rămâne.** Nimic pe lanț nu îl obligă să revină și nu există oracol. Cu limitele neschimbate, cel mai rău caz: (a) pe perioadă, câștigă cel mult diferența dintre prețul-limită și prețul pieței pe cel mult `periodCap` USDvf; (b) nu se mai întoarce și păstrează cel mult `periodCap` o singură dată, după care rezerva rămâne închisă; (c) poate bloca deschiderile o perioadă deschizând și anulând buyback-uri (limită acceptată).
- **Nu există cale de „trecere pe pierderi".** Dacă operatorul dispare cu un buyback deschis, rezerva rămâne închisă până când cineva cu `OPERATOR_ROLE` returnează sau acoperă exact acea sumă.
- **Protecția e cât de bun e prețul-limită**, setat manual; nimic nu îl actualizează când piața se mișcă.
- **În pauza USDvf** termenele continuă să curgă; un buyback poate deveni întârziat fără să poată fi anulat. Nu are penalizare: doar blochează deschiderile (oricum blocate) și marchează `late`.
- **Tokenul EDM nu e de încredere:** o ardere care pretinde succes fără să ardă, sau un transfer care livrează mai puțin, sunt detectate.
- **Administratorul `TradeSettlement`** decide dacă taxele ajung aici (`setBurnReserve`).
- **Circuitul închis (D-30) nu a schimbat contractul.** Rezerva e admisă ca participant la instalare, deci primește taxele; regula tokenului se aplică la ce mută ea: desk-ul unui buyback și trezoreria din `sweepAfterCap` trebuie să fie participanți, iar returul (`cancelBuyback`, restul închiderii finale) intră în rezervă și merge mereu.
- „Ars" pe L2 nu scade oferta EDM de pe Ethereum; vezi `L2EDM` și `L1EDMBurnLedger`.

---

## `L1EDSD`
**Fișier:** `src/bridge/L1EDSD.sol` · **Lanț:** L1 (Ethereum) · **Upgradabil:** nu

**Nu se implementează la lansare (D-30).** Cât timp USDvf e închis, nimic nu poate trece pe Ethereum (`L2StandardBridge` nu poate fi niciodată participant), deci `L1EDSD` nu are rost. Scriptul de instalare nu îl instalează cu `EDSD_TRANSFERS=closed` (implicit), refuză variabilele `L1_EDSD_*` în acest mod și scrie în fișierul de adrese `bridge.L1EDSD: null` și `bridge.edsd: null`; `script/bridge/deploy-l1-edsd.js` refuză cât timp `transfersOpen()` e fals; relayer-ul sare peste sursa `edsd-bridge`. `L1EDSD` apare doar după `openTransfers()`, instalat atunci cu `deploy-l1-edsd.js`, urmat de pornirea monitorizării punții. Nu face parte dintr-un prim audit în modul închis. Descrierea de mai jos este a contractului așa cum e construit, pentru perioada de după deschidere.

**La ce folosește.** Este forma USDvf pe Ethereum, numită public „USD Verified (bridged)", simbol USDvf, 6 zecimale. Un deținător care trece USDvf liberi de pe EDMA L2 pe Ethereum prin puntea standard a rollup-ului primește `L1EDSD`. Fiecare `L1EDSD` e acoperit de un USDvf ținut în escrow de `L2StandardBridge` pe L2. Nu are lock-uri, răscumpărare sau controllere: pentru răscumpărare, deținătorul trece înapoi pe L2 și folosește `EDSD.requestRedemption`.

**Cum se leagă de restul.**
- **L2 → Ethereum:** deținătorul aprobă `L2StandardBridge` și apelează `bridgeERC20`/`bridgeERC20To` cu perechea (`EDSD`, `L1EDSD`). Puntea ia USDvf cu `transferFrom` (deci doar sold liber și doar fără pauză) și îi ține în escrow pe L2. După dovada și finalizarea retragerii pe Ethereum (7 zile pe o rețea publică), `L1StandardBridge` apelează `L1EDSD.mint`.
- **Ethereum → L2:** deținătorul apelează `bridgeERC20[To]` cu (`L1EDSD`, `EDSD`) pe `L1StandardBridge`, care apelează `L1EDSD.burn` (fără aprobare). Apoi `L2StandardBridge` transferă USDvf din escrow destinatarului.
- Singurul care emite și arde este `BRIDGE` (proxy-ul `L1StandardBridge`), fixat la instalare.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (multisig pe Ethereum) | Acordă/retrage `PAUSER_ROLE`; `unpause` | Nu poate emite, arde, muta tokeni sau schimba puntea |
| `PAUSER_ROLE` (guardian) | `pause` | Nu poate relua |
| `BRIDGE` (`L1StandardBridge`, nu e un rol, e o adresă fixă) | `mint`, `burn` | — |
| Oricine | Transferuri, `approve` | — |

**Ce ține minte (stare).** Soldurile ERC-20, alocările, starea de pauză, rolurile; imutabile: `REMOTE_TOKEN` (adresa `EDSD` pe L2), `BRIDGE`.

### Funcții care schimbă starea

#### Constructorul `L1EDSD(bridge, remoteToken, name, symbol, admin, adminDelay)`
- Verifică: punte și token la distanță nenule; puntea are cod; nume și simbol nevide; plus regulile `PermanentAdmin`.
- Erori: `ZeroAddress`, `NotAContract`, `EmptyString`, `AccessControlInvalidDefaultAdmin`, `DefaultAdminDelayTooLong`.
- Adresa `remoteToken` este pe alt lanț și nu poate fi verificată aici.

#### `mint(to, amount)`
- **Cine o poate apela:** doar `BRIDGE`.
- **Ce face:** emite `amount` la `to`.
- **Când refuză (erori):** `OnlyBridge(caller)`; `EnforcedPause`; `ERC20InvalidReceiver` (destinatar zero).
- **Ce evenimente emite:** `Transfer(0, to, amount)`; `Mint(to, amount)`.
- **De reținut:** Dacă tokenul e în pauză la finalizarea unei retrageri, `mint` eșuează, `L1CrossDomainMessenger` marchează mesajul ca eșuat, iar oricine îl poate relua (`relayMessage`) după ridicarea pauzei. USDvf așteaptă între timp în escrow-ul de pe L2.

#### `burn(from, amount)`
- **Cine o poate apela:** doar `BRIDGE`.
- **Ce face:** arde `amount` din soldul lui `from` (puntea trece propriul apelant ca `from`; nu e nevoie de alocare).
- **Când refuză (erori):** `OnlyBridge`; `EnforcedPause`; `ERC20InsufficientBalance`.
- **Ce evenimente emite:** `Transfer(from, 0, amount)`; `Burn(from, amount)`.
- **De reținut:** În pauză, depunerea înapoi spre L2 eșuează întreagă; nu se trimite nimic.

#### `pause()` / `unpause()`
- **Cine o poate apela:** `pause` — `PAUSER_ROLE`; `unpause` — `DEFAULT_ADMIN_ROLE`.
- **Ce face:** oprește/repornește orice mișcare: transferuri, `mint`, `burn`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause`; `ExpectedPause`.
- **Ce evenimente emite:** `Paused` / `Unpaused`.

#### `transfer`, `transferFrom`, `approve` (ERC-20 standard)
- Oricine; eșuează în pauză (`EnforcedPause`) și cu erorile standard OpenZeppelin. Nicio restricție de deținător, nicio listă neagră.

Plus funcțiile moștenite de administrare (vezi `PermanentAdmin`).

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `remoteToken()` / `REMOTE_TOKEN` | Adresa `EDSD` pe EDMA L2. |
| `bridge()` / `BRIDGE` | Proxy-ul `L1StandardBridge`. |
| `decimals()` | 6 (puntea mută sume brute, fără conversie). |
| `name()` / `symbol()` | Date la instalare (decis: „USD Verified (bridged)" / „USDvf"). |
| `supportsInterface(id)` | Adevărat pentru IERC165, `IOptimismMintableERC20` și interfețele de control al accesului; **fals** pentru `ILegacyMintableERC20` (așa cere puntea pentru un token pe L1). |
| `PAUSER_ROLE` | `keccak256("PAUSER_ROLE")`. |
| `paused()`, `balanceOf`, `totalSupply`, `allowance` | Standard. |

### Evenimente

| Eveniment | Când apare |
|---|---|
| `Mint(account, amount)` | La `mint` (ca la `OptimismMintableERC20`). |
| `Burn(account, amount)` | La `burn`. |
| `Transfer` / `Approval` | Standard. |
| `Paused` / `Unpaused`, evenimentele de roluri | Vezi `PermanentAdmin`. |

### Limite și lucruri de știut
- **Invariant de ofertă:** `L1EDSD.totalSupply() ≤ L2StandardBridge.deposits(EDSD, L1EDSD)` mereu, cu egalitate când nu e niciun mesaj în tranzit. Rezervele acoperă `EDSD.totalSupply()`; `L1EDSD.totalSupply()` nu trebuie adunat la el.
- **Încredere:** oferta de pe Ethereum e exact atât de sigură cât proxy-ul `L1StandardBridge`, cine îl poate upgrada și sistemul de dovezi al rollup-ului. Niciun rol EDMA nu poate emite `L1EDSD` și nu poate atinge escrow-ul de pe L2.
- **Pierderi definitive din greșeli de utilizator** (nu pot fi prevenite de contract): adresă greșită a tokenului L1 la ieșirea de pe L2 (USDvf rămân în escrow sub altă pereche); întoarcere spre adresa contractului `EDSD` sau spre adresa zero (`L1EDSD` e ars, depunerea nu poate ajunge); ieșire spre adresa zero.
- **Refuzuri:** `L2StandardBridge.withdraw`/`withdrawTo` (căile vechi) nu funcționează pentru USDvf; `bridgeERC20` apelat de un contract e refuzat, deci contractele și Safe-urile folosesc `bridgeERC20To`.
- **Oricine poate crea alt token L1 care pretinde `EDSD` ca token la distanță;** are escrow separat și nu e USDvf. Trebuie publicată o singură adresă oficială.
- **De ce token propriu, nu din fabrica OP:** tokenul din fabrică nu are pauză și administrator, dă Permit2 o alocare nelimitată și are nume/simbol alese de primul apelant.
- **Pauza oprește și emiterile.** Dacă emiterile ar trebui să rămână posibile în pauză e o întrebare deschisă (O-29).
- **Fix după instalare:** puntea, tokenul la distanță, nume, simbol, zecimale.

---

## `L2EDM`
**Fișier:** `src/bridge/L2EDM.sol` · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** EDM este nativ pe Ethereum. `L2EDM` este forma lui pe EDMA L2 pentru puntea standard: `L2StandardBridge` îl emite când EDM e depus pe L1 și îl arde când un deținător retrage, exact ca un `OptimismMintableERC20` standard. În plus, permite unui **deținător** să-și ardă definitiv EDM pe L2 (`burn(uint256)`, `burnFrom`); aceasta este arderea folosită de `BurnReserve`. Contorul de EDM arși poate fi trimis pe Ethereum, către `L1EDMBurnLedger`.

**Cum se leagă de restul.**
- Este apelat de `L2StandardBridge` (`mint`, `burn(address,uint256)`), de deținători și de `BurnReserve` (`burn(uint256)`), și de oricine pentru `reportBurned`.
- Apelează `L2CrossDomainMessenger.sendMessage` în `reportBurned`, cu destinația `L1EDMBurnLedger.receiveTotalBurned`.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `BRIDGE` (`L2StandardBridge`, adresă fixă) | `mint`, `burn(address,uint256)` | — |
| Orice deținător | `burn(uint256)` pe propriul sold; `burnFrom` cu alocare; transferuri | Nu poate retrage EDM ars |
| Oricine | `reportBurned` | — |

Nu are administrator, pauză sau upgrade.

**Ce ține minte (stare).**
- Imutabile: `REMOTE_TOKEN` (EDM pe Ethereum), `BRIDGE`, `MESSENGER`, `BURN_LEDGER` (sau zero).
- `totalBurned`: EDM distruși de deținători, crește mereu.
- `totalBridgedIn` / `totalBridgedOut`: EDM emiși pentru depuneri / arși de punte pentru retrageri.
- `lastReportedBurned`: `totalBurned` la ultimul raport.
- Soldurile ERC-20 și alocările.

### Funcții care schimbă starea

#### Constructorul `L2EDM(bridge, remoteToken, messenger, burnLedger, name, symbol)`
- Verifică: punte, token la distanță și mesager nenule; puntea și mesagerul au cod; nume și simbol nevide. `burnLedger` poate fi zero (fără oglindire pe L1).
- Erori: `ZeroAddress`, `NotAContract`, `EmptyString`.

#### `mint(to, amount)`
- **Cine o poate apela:** doar `BRIDGE`.
- **Ce face:** crește `totalBridgedIn`, emite `amount` la `to`.
- **Când refuză (erori):** `OnlyBridge`; `ERC20InvalidReceiver`.
- **Ce evenimente emite:** `Transfer(0, to, amount)`; `Mint(to, amount)`.

#### `burn(from, amount)` (varianta cu adresă, a punții)
- **Cine o poate apela:** doar `BRIDGE`.
- **Ce face:** crește `totalBridgedOut`, arde `amount` din soldul lui `from`. Puntea de pe L1 eliberează aceeași sumă după finalizare.
- **Când refuză (erori):** `OnlyBridge`; `ERC20InsufficientBalance`.
- **Ce evenimente emite:** `Transfer(from, 0, amount)`; `Burn(from, amount)`.

#### `burn(amount)` (varianta deținătorului)
- **Cine o poate apela:** orice deținător, pe propriul sold.
- **Ce face, pas cu pas:**
  1. Suma trebuie să fie > 0.
  2. Crește `totalBurned` cu `amount`.
  3. Arde `amount` din soldul apelantului (oferta totală pe L2 scade).
- **Când refuză (erori):** `ZeroAmount`; `ERC20InsufficientBalance`.
- **Ce evenimente emite:** `Transfer(account, 0, amount)`; `PermanentBurn(account, operator, amount, totalBurned)`.
- **De reținut:** EDM-ul de pe L1 care îl acoperea rămâne în escrow-ul `L1StandardBridge` pentru totdeauna. În ethers se apelează explicit `token["burn(uint256)"](amount)`, din cauza celor două variante de `burn`.

#### `burnFrom(account, amount)`
- **Cine o poate apela:** oricine are alocare de la `account`.
- **Ce face:** consumă alocarea, apoi la fel ca `burn(amount)` pe soldul lui `account`.
- **Când refuză (erori):** `ERC20InsufficientAllowance`; `ZeroAmount`; `ERC20InsufficientBalance`.
- **Ce evenimente emite:** `Transfer`; `PermanentBurn` cu `operator` = apelantul. Consumarea alocării nu emite `Approval` (comportamentul OpenZeppelin 5); o alocare nelimitată nu scade.

#### `reportBurned(minGasLimit)` → `reported`
- **Cine o poate apela:** oricine, oricând.
- **Ce face, pas cu pas:**
  1. Registrul L1 trebuie să fie setat.
  2. `minGasLimit` trebuie să fie între 400.000 și 1.000.000.
  3. Salvează `lastReportedBurned = totalBurned`.
  4. Trimite prin `L2CrossDomainMessenger` mesajul `receiveTotalBurned(totalBurned)` către `L1EDMBurnLedger`.
- **Când refuză (erori):** `LedgerNotSet`; `GasLimitOutOfRange(given, min, max)`.
- **Ce evenimente emite:** `BurnReported(totalBurned, ledger, minGasLimit)`; plus evenimentele mesagerului.
- **De reținut:** Mesajul ajunge pe Ethereum doar după ce cineva dovedește și finalizează retragerea (7 zile pe o rețea publică). Registrul păstrează valoarea cea mai mare, deci ordinea și repetarea nu contează. `MIN_REPORT_GAS_LIMIT` = 400.000 e dimensionat pentru Ethereum după bifurcația Amsterdam (D-27): cazul cel mai scump măsurat în registru a fost 247.525 gaz. Un mesaj cu gaz insuficient nu se pierde: poate fi reluat pe L1 cu mai mult gaz.

#### `transfer`, `transferFrom`, `approve` (ERC-20 standard)
- Oricine, cu erorile standard OpenZeppelin. Nu există pauză.

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `remoteToken()` / `l1Token()` / `REMOTE_TOKEN` | EDM pe Ethereum. |
| `bridge()` / `l2Bridge()` / `BRIDGE` | `L2StandardBridge` (predeploy `0x4200…0010`). |
| `MESSENGER` | `L2CrossDomainMessenger` (predeploy `0x4200…0007`). |
| `BURN_LEDGER` | `L1EDMBurnLedger` pe Ethereum, sau zero. |
| `totalBurned()` | EDM ars de deținători, total. |
| `totalBridgedIn()` / `totalBridgedOut()` | EDM intrat / ieșit prin punte, total. |
| `lastReportedBurned()` | Ultima valoare trimisă pe L1. |
| `supportsInterface(id)` | Adevărat pentru IERC165, `ILegacyMintableERC20`, `IOptimismMintableERC20`. |
| `MIN_REPORT_GAS_LIMIT` / `MAX_REPORT_GAS_LIMIT` | 400.000 / 1.000.000. |
| `name`, `symbol`, `decimals` (18), `balanceOf`, `totalSupply`, `allowance` | Standard. |

### Evenimente

| Eveniment | Când apare |
|---|---|
| `Mint(account, amount)` | Emitere de către punte (depunere de pe L1). |
| `Burn(account, amount)` | Ardere de către punte (retragere spre L1). |
| `PermanentBurn(account, operator, amount, totalBurned)` | Ardere definitivă de către un deținător. |
| `BurnReported(totalBurned, ledger, minGasLimit)` | La `reportBurned`. |
| `Transfer` / `Approval` | Standard. |

### Limite și lucruri de știut
- **Relația de ofertă:** escrow-ul L1 pentru această pereche = oferta pe L2 + `totalBurned` (+ în tranzit). EDM ars e scos din circulație pe ambele lanțuri, **dar `EDM.totalSupply()` pe Ethereum nu scade**; numărul e publicat în `L1EDMBurnLedger`.
- „Pentru totdeauna" ține cât timp proxy-ul `L1StandardBridge` nu e upgradat ca să elibereze escrow-ul.
- **Nimic nu se mai poate schimba după instalare** (nici puntea, nici mesagerul, nici registrul L1). Dacă se alege altă variantă de ardere (opțiunea 3 din specificație, arderea prin retragere), trebuie aleasă înainte de instalarea pe o rețea publică.
- Nu are pauză: nu poate fi oprit în caz de incident.

---

## `L1EDMBurnLedger`
**Fișier:** `src/bridge/L1EDMBurnLedger.sol` · **Lanț:** L1 (Ethereum) · **Upgradabil:** nu

**La ce folosește.** Este locul unde Ethereum află câți EDM au fost arși pe EDMA L2. Primește contorul `totalBurned` de la `L2EDM` prin mesagerul rollup-ului și păstrează valoarea cea mai mare primită. Din el oricine poate citi „oferta efectivă": `EDM.totalSupply() − burnedOnL2`.

**Cum se leagă de restul.**
- Este apelat de `L1CrossDomainMessenger`, când acesta transmite un mesaj trimis de `L2EDM` (`receiveTotalBurned`).
- Citește `L1CrossDomainMessenger.xDomainMessageSender()` (cine a trimis de pe L2), `L1StandardBridge.deposits(EDM, l2Token)` (escrow-ul) și `EDM.totalSupply()`.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| Cel care a instalat contractul (`msg.sender` din constructor) | `setL2Token`, o singură dată | Nimic altceva; nu poate schimba valoarea arsă |
| `L1CrossDomainMessenger`, pentru un mesaj de la `L2EDM` | `receiveTotalBurned` | Nu poate scădea valoarea; nu poate trece de escrow |
| Oricine | Citirile | — |

Nu are proprietar, pauză sau upgrade. Nu poate muta niciun token.

**Ce ține minte (stare).** Imutabile: `MESSENGER`, `BRIDGE`, `EDM`, cel care a instalat. Variabile: `l2Token` (zero până la `setL2Token`), `burnedOnL2` (cea mai mare valoare primită), `updatedAt` (momentul L1 al ultimei creșteri).

### Funcții care schimbă starea

#### Constructorul `L1EDMBurnLedger(messenger, bridge, edm)`
- Verifică: toate trei nenule și cu cod. Reține apelantul ca „deployer".
- Erori: `ZeroAddress`, `NotAContract`.
- **De reținut:** Trebuie instalat **direct**, printr-o tranzacție CREATE simplă, de contul care va apela `setL2Token`. Instalat printr-o fabrică (CREATE2, Safe, CreateX), „deployer" devine fabrica, care de regulă nu poate apela `setL2Token`, iar registrul devine inutilizabil pentru totdeauna (limită acceptată).

#### `setL2Token(l2Token)`
- **Cine o poate apela:** doar cel care a instalat contractul, o singură dată.
- **Ce face:** reține adresa `L2EDM`, singurul expeditor acceptat.
- **Când refuză (erori):** `NotDeployer`; `L2TokenAlreadySet`; `ZeroAddress`.
- **Ce evenimente emite:** `L2TokenSet(l2Token)`.
- **De reținut:** O adresă greșită nu mai poate fi corectată. Registrul și `L2EDM` se referă unul la altul, de aceea una dintre adrese se setează după instalare.

#### `receiveTotalBurned(totalBurned)`
- **Cine o poate apela:** doar `L1CrossDomainMessenger`, în timp ce transmite un mesaj al cărui expeditor de pe L2 este `L2EDM`.
- **Ce face, pas cu pas:**
  1. `l2Token` trebuie să fie setat; apelantul trebuie să fie mesagerul; expeditorul de pe L2 trebuie să fie `l2Token`.
  2. Dacă valoarea nu e mai mare decât cea reținută, o ignoră (fără eroare) și emite `StaleReportIgnored`.
  3. Altfel verifică valoarea ≤ escrow-ul punții pentru pereche; o reține și notează momentul.
- **Când refuză (erori):** `L2TokenNotSet`; `NotMessenger`; `NotL2Token`; `BurnedExceedsEscrow(reported, escrowed)`. La eroare, mesagerul marchează mesajul ca eșuat și el poate fi reluat.
- **Ce evenimente emite:** `BurnedOnL2Updated(previous, burnedOnL2)` sau `StaleReportIgnored(reported, burnedOnL2)`.
- **De reținut:** Valoarea vine garantat de la `L2EDM` (prin dovada de retragere a rollup-ului) și e verificată față de escrow la fiecare actualizare.

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `burnedOnL2()` | EDM ars pe L2, ultima valoare primită (cea mai mare). |
| `updatedAt()` | Momentul ultimei creșteri (0 = niciodată). |
| `escrowed()` | EDM ținut de `L1StandardBridge` pentru perechea (EDM, `L2EDM`): tot ce e pe L2, în tranzit sau ars pe L2. |
| `escrowedNotBurned()` | Escrow minus `burnedOnL2`: cel mult cât se mai poate întoarce vreodată pe Ethereum prin punte. Zero (fără revert) dacă escrow-ul ar scădea vreodată sub `burnedOnL2`, ceea ce se poate întâmpla doar după o actualizare a punții (D-31). |
| `effectiveTotalSupply()` | `EDM.totalSupply()` pe Ethereum minus `burnedOnL2`; zero (fără revert) dacă oferta ar fi mai mică decât `burnedOnL2` (D-31). |
| `l2Token()`, `MESSENGER`, `BRIDGE`, `EDM` | Adresele reținute. |

### Evenimente

| Eveniment | Când apare |
|---|---|
| `L2TokenSet(l2Token)` | La `setL2Token`. |
| `BurnedOnL2Updated(previous, burnedOnL2)` | Când valoarea crește. |
| `StaleReportIgnored(reported, burnedOnL2)` | Când sosește o valoare veche sau repetată. |

### Limite și lucruri de știut
- Valoarea **întârzie** față de L2 cu timpul de raportare și de transmitere (7 zile pe o rețea publică), dar nu supraestimează niciodată arderea.
- „Oferta efectivă" este un număr publicat de registru, nu `totalSupply()` al tokenului. Exploratoarele arată 500M dacă nu li se spune să scadă registrul.
- Faptul că EDM ars rămâne în punte depinde de neupgradarea proxy-ului `L1StandardBridge`.
- Nu se știe în acest depozit ce poate face administratorul tokenului EDM de pe L1 (O-26).

---

## Fluxuri de la un capăt la altul

### Flux 1 · O comandă plătită pe etape
Exemplu: comandă de 100.000 USDvf, patru etape (20/20/30/30%). USDvf e închis, ca la lansare (D-30); trezoreria și `BurnReserve` au fost admise la instalare.
0. Furnizorul e înrolat în afara lanțului (KYC). Safe-ul de administrare al `EDSD`: `EDSD.admitParticipant(furnizor)` → `ParticipantSet(furnizor, true)`. Fără acest pas, pasul 2 eșuează cu `RecipientNotParticipant(furnizor)`.
1. Operatorul: `TradeSettlement.createOrder(orderId, furnizor, coridor, 100.000e6, etape)` → comanda `CREATED`, tranșe 20.000 / 20.000 / 30.000 / 30.000; `OrderCreated`.
2. Cumpărătorul plătește EDMA în afara lanțului. Operatorul: `TradeSettlement.fundOrder(orderId, paymentRef)` → citește `FeeRouter.feeTerms` și `FeeRouter.trancheCap`, apoi de patru ori `EDSD.mintLocked(furnizor, subjectOf(orderId, etapă), tranșă, paymentRef)`. Furnizorul vede `balanceOf` = 100.000 și `lockedOf` = 100.000. `OrderFunded`, `OrderFeeTermsFixed`.
3. Marfa e îmbarcată; atestatorii semnează. Oricine: `TradeSettlement.settle(orderId, „ON_BOARD", povHash, factHash, atestări)` → `PoVGate.verify` → PASS → `FeeRouter.computeFee` (taxă 100: 50 + 50) → `EDSD.release(lock, [treasury, burnReserve], [50, 50])`. Furnizorul are acum 19.900 USDvf liberi; trezoreria și `BurnReserve` câte 50. `MilestoneSettled`, chitanță disponibilă prin `getReceipt`.
4. Se repetă pentru celelalte etape. La ultima, comanda devine `COMPLETED` (`OrderCompleted`). Taxe totale: 500 USDvf (0,50%).
5. Furnizorul își folosește USDvf liberi: îi transferă (`EDSD.transfer`; cât timp USDvf e închis, doar către un participant) sau îi răscumpără: `EDSD.requestRedemption(sumă, payoutRef)` → EDMA plătește în afara lanțului → `EDSD.settleRedemption(id)` arde USDvf, mai puțin taxa de răscumpărare fixată la cerere, care merge la destinatarul ei (sau `rejectRedemption` îi returnează pe toți, fără taxă). Trecerea pe Ethereum (Flux 4) e posibilă doar după deschidere.

### Flux 2 · O etapă care nu se mai întâmplă
1. Dovezile unei etape devin îndoielnice. Operatorul: `TradeSettlement.setFrozen(orderId, etapă, true, motiv)` → `settle` pe acea etapă întoarce `FAIL_REVOKED`, `E_MILESTONE_FROZEN`, fără să consume dovada.
2. Se decide anularea. Operatorul: `TradeSettlement.cancelMilestone(orderId, etapă, refundRef)` → `EDSD.reclaim(lock, refundRef)` arde tranșa blocată din portofelul furnizorului. Dacă era ultima etapă deschisă, comanda devine `COMPLETED` (dacă alte etape fuseseră plătite) sau `CANCELLED`.
3. Pentru toată comanda: `TradeSettlement.cancelOrder(orderId, refundRef)` arde toate tranșele încă blocate; etapele plătite rămân plătite.
4. EDMA rambursează cumpărătorul în afara lanțului, sub `refundRef`. Toate acestea merg și cu tokenul sau contractul de decontare în pauză.

### Flux 3 · De la taxă la EDM ars și raportat pe Ethereum
1. Jumătatea de ardere a fiecărei taxe ajunge în `BurnReserve` ca USDvf (din `EDSD.release`).
2. Administratorul a setat limitele și `BurnReserve.setMinEdmPerEdsd(4e18)` (cel mult 0,25 USDvf pe EDM).
3. Cât timp USDvf e închis, portofelul de ieșire (desk-ul) a fost admis înainte de administratorul `EDSD` (`admitParticipant`). Operatorul: `BurnReserve.openBuyback(10.000e6, portofelOffRamp, ref)` → USDvf pleacă spre portofelul de ieșire; termen `dueAt`. Portofelul răscumpără USDvf la EDMA (`EDSD.requestRedemption` …) și cumpără EDM pe piață pe Ethereum.
4. EDM e adus pe L2 prin puntea standard: pe Ethereum `L1StandardBridge.bridgeERC20To(EDM, L2EDM, operator, …)`; pe L2 `L2StandardBridge` apelează `L2EDM.mint(operator, sumă)`.
5. Operatorul aprobă rezerva pentru EDM și apelează `BurnReserve.closeBuyback(id, 45.000e18, purchaseRef)` → verifică ≥ 40.000 EDM → trage EDM → `L2EDM.burn(uint256)` → oferta pe L2 scade, `L2EDM.totalBurned` crește → `BuybackClosed` cu prețul implicit (aici 0,2222 USDvf/EDM).
6. Oricine: `L2EDM.reportBurned(400.000)` → `L2CrossDomainMessenger.sendMessage(...)`. După dovadă și finalizare pe Ethereum, `L1CrossDomainMessenger` apelează `L1EDMBurnLedger.receiveTotalBurned(total)` → `burnedOnL2` crește; `effectiveTotalSupply()` scade. `EDM.totalSupply()` pe Ethereum rămâne neschimbat.

### Flux 4 · USDvf pe Ethereum și înapoi
**Doar după deschidere (D-30).** La lansare acest flux nu există: pasul 1 eșuează cu `RecipientNotParticipant(L2StandardBridge)`, iar `L1EDSD` nu e instalat. Pentru deschidere: Safe-ul de administrare apelează `EDSD.openTransfers()` (definitiv), apoi se instalează `L1EDSD` cu `script/bridge/deploy-l1-edsd.js` și pornește monitorizarea punții.
1. Furnizorul are USDvf liberi pe L2. Aprobă `L2StandardBridge` și apelează `bridgeERC20To(EDSD, L1EDSD, destinatarL1, sumă, gaz, date)`. Puntea ia USDvf cu `EDSD.transferFrom` (sold blocat refuzat cu `InsufficientFreeBalance`) și îi ține în escrow.
2. Retragerea e dovedită și finalizată pe Ethereum; `L1StandardBridge` apelează `L1EDSD.mint(destinatarL1, sumă)`. Dacă `L1EDSD` e în pauză, mesajul eșuează și se reia cu `relayMessage` după ridicarea pauzei.
3. Pe Ethereum, `L1EDSD` circulă liber (transferuri ERC-20).
4. Întoarcerea: deținătorul apelează pe `L1StandardBridge` `bridgeERC20To(L1EDSD, EDSD, destinatarL2, sumă, …)` → `L1EDSD.burn(deținător, sumă)`; după câteva minute `L2StandardBridge` transferă USDvf din escrow la destinatarul de pe L2. Destinatarul nu trebuie să fie contractul `EDSD` sau adresa zero (pierdere definitivă).
5. Pe L2, deținătorul poate răscumpăra cu `EDSD.requestRedemption`.

### Flux 5 · Circuitul închis: admitere, scoatere, ieșire
1. La instalare (`EDSD_TRANSFERS=closed`, implicit), cel care instalează, încă administrator al `EDSD`, apelează `EDSD.admitParticipants([trezorerie, BurnReserve])`; fișierul de adrese primește `closedLoop: {transfersOpen: false, participants: [...]}`.
2. La înrolarea unui furnizor sau a unui desk de buyback, Safe-ul de administrare: `EDSD.admitParticipant(adresă)` sau, pentru un lot, `admitParticipants([...])` (totul sau nimic).
3. O relație încetează: `EDSD.removeParticipant(adresă)`. Adresa nu mai poate primi nimic; își păstrează soldul și lock-urile, lock-urile se eliberează în continuare, iar ea poate plăti un participant sau răscumpăra: `EDSD.requestRedemption` → `settleRedemption` (arde) sau `rejectRedemption` (USDvf se întorc la ea, deși nu mai e participant).
4. Starea se citește cu `isParticipant`, `transfersOpen` și din evenimentele `ParticipantSet` / `TransfersOpened` (instrumentul de operațiuni `participants`).
5. Când proprietarul decide deschiderea: `EDSD.openTransfers()` → `TransfersOpened`; apoi Flux 4.

### Flux 6 · O comandă de piață cu subfurnizori, litigiu și modificare
Exemplu cu termenii instalării (taxa de eliberare 0, taxa de transfer 100 bps). Furnizorul principal și subfurnizorii sunt participanți USDvf; cheile clientului, ale inspectorului și ale arbitrului sunt atestatori ai aplicației de comerț, cu rolurile `CLIENT`, `INDEPENDENT`, `ARBITER`, sub organizațiile lor, aprobați de rețea pentru `MARKET_MILESTONE`.
1. Operatorul: `TradeSettlement.createMarketOrder(orderId, furnizor, coridor, 1.000.000e6, clientOrg, arbiterOrg, groupRef, etape)` cu o etapă de avans de 300.000 (`independentOrg` = 0, schema `MARKET_ADVANCE_V1`) și două etape inspectate de 350.000 (organizația inspectorului, schema `MARKET_MILESTONE_V1`) → `OrderCreated`, `MarketOrderCreated`, trei `MarketMilestoneSet`. Avansul (30%) e exact la plafonul de 3000 bps.
2. Clientul plătește. Operatorul: `fundMarketOrder(orderId, paymentRef, 0, 100)` → termenii routerului sunt cei așteptați; trei lock-uri în portofelul furnizorului; `OrderFunded`, `OrderFeeTermsFixed(…, 0, 1)`, `TransferFeeTermsFixed(…, 100, 100)`.
3. Operatorul: `allocate(orderId, „LOT1", sub1, 200.000e6, true, consimțământ1)` → indice 0, `ACCEPTED`; `allocate(orderId, „LOT1", sub2, 50.000e6, false, 0)` → indice 1, `OFFERED`. Nu se mișcă nimic.
4. Clientul aprobă avansul: o atestare a cheii clientului; oricine: `settle(orderId, „ADVANCE", …)` → 300.000 liberi la furnizor.
5. Clientul și inspectorul aprobă „LOT1"; oricine: `settle` → un `release`: sub1 primește 198.000, trezoreria și `BurnReserve` câte 1.000, furnizorului îi rămân 150.000; `AllocationPaid` (indice 0), `AllocationLapsed` (indice 1), `MilestoneSettled(…, fee 0, netToSupplier 150.000)`.
6. Apare un litigiu pe „LOT2": `setFrozen(orderId, „LOT2", true, motiv)`. Se decide o împărțire: `amendMilestones(orderId, [{„LOT2A", 200.000e6, MARKET_MILESTONE_V1, inspector, frozen: true, []}, {„LOT2B", 150.000e6, …, frozen: true, []}], amendRef, 0)` → „LOT2" devine `REPLACED` (lock ars sub `amendRef`), două etape noi înghețate, emise sub `amendRef`; `MilestonesAmended(…, 350.000, 350.000, 1.000.000)`.
7. Arbitrul semnează cererea sub `arbitrationSchemaId` (SDK: `arbiterClaimFor`); oricine: `settle(orderId, „LOT2A", …, [atestareArbitru])` → 200.000 liberi la furnizor. Operatorul: `cancelMilestone(orderId, „LOT2B", refundRef)` → 150.000 arși; rambursarea către client se face în afara lanțului. Comanda devine `COMPLETED`.


---

# Partea 3 · Energie: dispozitive, certificate și registre

Fluxul de energie (în specificație: „Stream B”, §8) transformă producția de energie verificată în active pe lanț. Are patru piese: o bibliotecă pentru seriile de registru (`EnergySerial`), un registru contabil de unități de energie (`EnergyLedger`), un contract de certificate ERC-721 (`EnergyCertificate`) și contractul de aplicație care le leagă pe toate de PoV (`EnergyApplication`). Toate rulează pe L2 (EDMA) și niciunul nu este upgradabil.

**Cum devine energia verificată certificat.** Un operator înregistrează un dispozitiv (contor, invertor) și îl leagă de un producător. Atestatorii contorului semnează o „fereastră de contor”: dispozitivul, producătorul, intervalul de timp și câți kWh s-au produs. Oricine poate trimite fereastra la `EnergyApplication`, care întreabă poarta PoV (`PoVGate`). Dacă poarta răspunde PASS, `EnergyLedger` creditează producătorului 1 unitate ETT pentru fiecare 10 kWh. Unitățile ETT nu se pot transfera. Producătorul poate apoi „arde” 100 de unități ETT (1 MWh) ca să primească un certificat CLE (energie curată). Separat, un certificat GRO (carbon) se emite direct pe baza unei atestări că o anumită serie dintr-un registru extern (de exemplu Verra) acoperă N tone de CO2.

```
fereastră de contor ──PoV──▶ unități ETT (EnergyLedger, netransferabile, 1 la 10 kWh)
100 unități ETT ───────────▶ 1 certificat CLE (1 MWh), fără serie de registru
legare serie ───────PoV────▶ o serie de registru atașată unui CLE existent
cerere de carbon ───PoV────▶ 1 certificat GRO cu N tone întregi de CO2
```

**Cum se previne dubla numărare.** Pe mai multe niveluri:
- aceeași fereastră a unui dispozitiv nu poate fi emisă de două ori: poarta PoV păstrează o cheie de unicitate (dispozitiv + început + sfârșit), iar aplicația ține o listă ordonată a ferestrelor emise și refuză orice fereastră care se suprapune, chiar și parțial, cu una deja emisă;
- un dispozitiv are un interval de valabilitate, iar un dispozitiv care îl înlocuiește pe altul nu poate acoperi nicio secundă din intervalul predecesorului;
- puterea maximă a dispozitivului limitează câți kWh poate declara într-o fereastră;
- unitățile ETT consumate pentru un CLE dispar definitiv;
- o pereche (registru, serie) aparține cel mult unui certificat, din oricare familie, pentru totdeauna, chiar și după retragere.

**Ce este o serie.** Seria este identificatorul unei unități (sau al unui bloc de unități) într-un registru extern de certificate: Verra, I-REC, Gold Standard etc. Pe lanț, seria se acceptă doar într-o singură scriere „canonică”: cifre `0-9`, litere mari `A-Z` și cratimă `-`, cratima numai între două caractere alfanumerice, maxim 128 de octeți. Identitatea seriei (cheia ei de unicitate) ignoră cratimele, cu excepția registrelor cărora administratorul le-a fixat un format cu număr fix de câmpuri. Registrele în sine sunt pe o listă albă a administratorului.

---

## EnergySerial
**Fișier:** `src/energy/EnergySerial.sol` · **Lanț:** L2 (EDMA) · **Upgradabil:** nu (bibliotecă internă, compilată în contractele care o folosesc)

**La ce folosește.** Definește singura scriere acceptată a unei serii de registru și felul în care din serie se calculează cheia de unicitate. Scopul este ca două scrieri pe care un om le citește ca fiind aceeași serie (de exemplu `ABC-123` și `ABC123`) să nu poată deveni două chei diferite, deci două certificate pentru aceeași unitate.

**Cum se leagă de restul.** Este folosită de `EnergyApplication` (verificări înainte de a întreba poarta și calculul fact hash-ului) și de `EnergyCertificate` (verificări la emitere și la legare, cheia de unicitate). Nu are stare și nu apelează nimic.

**Regula de conversie (în afara lanțului).** Lanțul nu convertește nimic; refuză tot ce nu este deja canonic. Cine trimite o serie trebuie să o convertească întâi, după convenția scrisă în fișier: (1) se elimină spațiile de la capete; (2) literele devin majuscule; (3) orice separator din interior (spațiu, `/`, `_`, `.`) devine `-`; (4) cratimele consecutive se reduc la una, iar cele de la capete se elimină.

**Formatul pe registru (`fieldCount`).**

| `fieldCount` | Ce serii se acceptă | Cheia se calculează din |
|---|---|---|
| 0 (liber, implicit) | orice serie canonică | seria fără cratime |
| 1 | serii canonice fără nicio cratimă | seria (identic cu formatul liber, nu are cratime) |
| n ≥ 2 | serii canonice cu exact n − 1 cratime (n câmpuri nevide) | seria așa cum e scrisă, cu cratime |

### Funcții (toate `internal pure`)

#### `isCanonical(serial)`
- **Ce întoarce:** `true` dacă seria are cel puțin un octet, fiecare octet este `0-9`, `A-Z` sau `-`, nu începe și nu se termină cu `-` și nu are două `-` alăturate (deci are cel puțin un caracter alfanumeric).
- **De reținut:** nu verifică lungimea maximă; aceasta o verifică apelantul (128 de octeți în `EnergyCertificate`). Literele mici, spațiile, orice altă punctuație și octeții non-ASCII sunt refuzați.

#### `fitsFormat(serial, fieldCount)`
- **Ce întoarce:** `true` dacă seria se potrivește formatului: 0 = orice; 1 = nicio cratimă; n ≥ 2 = exact n − 1 cratime.
- **De reținut:** presupune că seria a fost deja verificată ca fiind canonică (deci niciun câmp gol).

#### `keyHash(serial)`
- **Ce întoarce:** `keccak256` al seriei din care s-au scos toate cratimele.
- **De reținut:** scrisă în assembly pentru cost mic de gaz; nu verifică dacă seria e canonică.

#### `keyHashFor(serial, fieldCount)`
- **Ce întoarce:** `keyHash(serial)` (fără cratime) pentru formatele 0 și 1; `keccak256(serial)` (cu cratime) pentru formatul n ≥ 2.

### Limite și lucruri de știut
- **Intervale suprapuse.** O serie care descrie un interval de unități (de exemplu `…-82392411-82392660-…`) este un simplu șir de caractere. Două șiruri diferite ale căror intervale se suprapun sunt două chei diferite. Refuzul celui de-al doilea este datoria atestatorului registrului, în afara lanțului (limită acceptată, §17.6 punctul 2).
- **Formatul liber unește serii.** În formatul 0, două serii care diferă doar prin poziția unei cratime (`12-345` și `123-45`) sunt aceeași cheie: cine trimite primul o blochează pe cealaltă pentru totdeauna. Remediul este un format fix (n ≥ 2), setat înainte de prima serie a registrului (§17.6 punctele 12–13).

---

## EnergyLedger
**Fișier:** `src/energy/EnergyLedger.sol` (interfață: `src/interfaces/IEnergyLedger.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este registrul contabil al unităților ETT. O unitate ETT înseamnă exact 10 kWh de producție garantată de o înregistrare PoV. Unitățile nu sunt un token: nu au transfer, aprobare sau allowance, deci nu pot părăsi producătorul căruia i-au fost emise decât prin consumare (transformare în certificat CLE). Fiecare emitere păstrează proveniența: dispozitivul, fereastra, kWh și înregistrarea PoV.

**Cum se leagă de restul.** Singurul care poate apela `mint` și `consume` este contractul de aplicație (`EnergyApplication`), numit o singură dată prin `setApplication`. Registrul nu apelează niciun alt contract și nu consultă poarta PoV: are încredere că aplicația îi trimite id-ul unei înregistrări PASS tocmai obținute.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `admin` (adresă fixă, imutabilă, dată la instalare; în scriptul de deploy este contul care face instalarea) | să numească aplicația, o singură dată (`setApplication`) | să emită, să consume, să schimbe aplicația, să transfere sau să renunțe la rol (nu există rol de transferat) |
| `application` (contractul `EnergyApplication`) | `mint`, `consume` | nimic altceva; nu poate fi schimbată |
| oricine | să citească | să miște unități |

**Ce ține minte (stare).**
- adresa administratorului (imutabilă) și adresa aplicației (setată o dată);
- soldul, totalul emis și totalul consumat pentru fiecare producător;
- totalurile globale emise și consumate;
- fiecare intrare de emitere (id secvențial de la 1): dispozitiv, producător, început și sfârșit de fereastră, kWh, id-ul înregistrării PoV, momentul emiterii;
- fiecare consumare (id secvențial de la 1): producător, unități, motiv, moment;
- două indexuri: fereastră (dispozitiv + început + sfârșit) → intrare, și înregistrare PoV → intrare.

### Funcții care schimbă starea

#### `setApplication(application)`
- **Cine o poate apela:** doar `admin`.
- **Ce face, pas cu pas:**
  1. verifică apelantul;
  2. verifică că aplicația nu a fost deja setată;
  3. verifică adresa nenulă;
  4. salvează adresa aplicației.
- **Când refuză (erori):** apelantul nu e administratorul (`NotAdmin`); aplicația e deja setată (`ApplicationAlreadySet`); adresa e zero (`ZeroAddress`).
- **Ce evenimente emite:** `ApplicationSet`.
- **De reținut:** se poate face o singură dată, ireversibil. După aceea administratorul nu mai are nicio putere. Scriptul de deploy o apelează imediat după instalare.

#### `mint(producer, deviceId, windowStart, windowEnd, kWh, recordId)`
- **Cine o poate apela:** doar aplicația.
- **Ce face, pas cu pas:**
  1. verifică apelantul;
  2. verifică că producătorul, dispozitivul și înregistrarea sunt nenule, că sfârșitul ferestrei e după început și că kWh e pozitiv, multiplu de 10 și sub 2^128;
  3. verifică că exact această fereastră (dispozitiv + început + sfârșit) nu are deja o intrare și că înregistrarea PoV nu a fost deja folosită;
  4. calculează unitățile (`kWh / 10`), creează intrarea cu id-ul următor, completează cele două indexuri;
  5. crește soldul și totalul emis al producătorului și totalul global emis.
- **Când refuză (erori):** apelant greșit (`NotApplication`); producător zero (`ZeroAddress`); dispozitiv zero (`ZeroDeviceId`); înregistrare zero (`ZeroRecordId`); fereastră inversată sau goală (`InvalidWindow`); kWh zero, nemultiplu de 10 sau prea mare (`InvalidKWh`); fereastra are deja intrare (`WindowAlreadyMinted`); înregistrarea a mai fost folosită (`RecordAlreadyUsed`).
- **Ce evenimente emite:** `ETTMinted`.
- **De reținut:** registrul verifică doar fereastra identică. Refuzul ferestrelor care se suprapun parțial îl face aplicația. Constanta `KWH_PER_UNIT` = 10.

#### `consume(producer, units, reason)`
- **Cine o poate apela:** doar aplicația.
- **Ce face, pas cu pas:**
  1. verifică apelantul, unități > 0, motiv nenul;
  2. verifică că producătorul are destule unități;
  3. scade soldul, crește consumul producătorului și totalul global consumat;
  4. înregistrează consumarea cu id-ul următor.
- **Când refuză (erori):** apelant greșit (`NotApplication`); zero unități (`ZeroUnits`); motiv zero (`ZeroReason`); sold insuficient (`InsufficientBalance`).
- **Ce evenimente emite:** `ETTConsumed`.
- **De reținut:** unitățile consumate nu mai revin niciodată; nu există altă funcție care să crească un sold în afară de `mint`. Aplicația folosește motivul `keccak256("CLE_MINT")`.

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `KWH_PER_UNIT()` | Constanta 10: 1 unitate = 10 kWh; unitățile nu au zecimale. |
| `admin()` | Adresa fixă care a putut numi aplicația. |
| `application()` | Contractul de aplicație (zero până la `setApplication`). |
| `balanceOf(producer)` | Unitățile pe care producătorul le are și nu le-a consumat. |
| `mintedOf(producer)` | Unitățile emise vreodată producătorului. |
| `consumedOf(producer)` | Unitățile producătorului consumate vreodată. |
| `totalMinted()` | Total unități emise vreodată. |
| `totalConsumed()` | Total unități consumate vreodată. |
| `totalAvailable()` | Unități existente: `totalMinted − totalConsumed`. |
| `entryCount()` | Numărul de intrări de emitere (cel mai mare id). |
| `consumptionCount()` | Numărul de consumări (cel mai mare id). |
| `getEntry(entryId)` | Intrarea cu toate câmpurile (inclusiv unitățile calculate); o intrare goală (id 0) dacă nu există. |
| `getConsumption(consumptionId)` | Consumarea; una goală (id 0) dacă nu există. |
| `entryOfWindow(deviceId, windowStart, windowEnd)` | Id-ul intrării pentru exact acea fereastră, sau 0. |
| `entryOfRecord(recordId)` | Id-ul intrării autorizate de acea înregistrare PoV, sau 0. |
| `windowKey(deviceId, windowStart, windowEnd)` | `keccak256(abi.encode(deviceId, windowStart, windowEnd))`: cheia ferestrei aici și, în același timp, fact hash-ul PoV al ferestrei de contor. |

### Evenimente

| Eveniment | Când apare |
|---|---|
| `ApplicationSet` | Administratorul a numit aplicația. |
| `ETTMinted` | S-au emis unități pentru o fereastră (id intrare, dispozitiv, producător, fereastră, kWh, unități, înregistrare). |
| `ETTConsumed` | S-au consumat unitățile unui producător (id consumare, producător, unități, motiv). |

### Limite și lucruri de știut
- Nu are pauză. Nu are nevoie: doar aplicația îl poate atinge, iar aplicația are pauză.
- Nu face apeluri externe, deci nu are suprafață de reentrancy.
- Invarianți declarați: total emis = suma soldurilor + total consumat; total emis = suma unităților din intrări și unități × 10 = kWh; o fereastră are cel mult o intrare și o înregistrare PoV susține cel mult o intrare; unitățile consumate nu revin.
- După `setApplication` nimic nu se mai poate schimba. Dacă aplicația ar trebui înlocuită, ar fi nevoie de un registru nou. Poarta PoV ar împiedica totuși re-emiterea istoricului printr-o aplicație nouă (cheia de unicitate a ferestrei este deja consumată în poartă).
- Revocarea înregistrării PoV a unei ferestre nu schimbă nimic aici: unitățile rămân (nu există clawback, O-17).

---

## EnergyCertificate
**Fișier:** `src/energy/EnergyCertificate.sol` (interfață: `src/interfaces/IEnergyCertificate.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este contractul certificatelor de energie și de carbon, un ERC-721 numit „EDMA Energy Certificate”, simbol „EDMA-CERT”. Are două familii: CLE (energie curată, 1 certificat = 1 MWh = 100 unități ETT consumate) și GRO (carbon, 1 certificat = o serie de registru extern, cu un număr de tone întregi de CO2). Certificatele se pot transfera ca orice NFT și pot fi retrase (consumate ca dovadă de compensare), după care nu se mai pot mișca. Contractul este și singura sursă de adevăr pentru unicitatea unei serii de registru, în ambele familii.

**Cum se leagă de restul.** Doar `EnergyApplication` poate emite certificate (`mint`) și poate lega o serie de un CLE (`bindSerial`). Contractul citește din aplicație formatul de serie al fiecărui registru (`registryFormat`), printr-un apel de citire, ca ambele contracte să calculeze aceeași cheie. Deținătorii (sau adresele aprobate de ei) transferă și retrag certificatele direct aici.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `admin` (adresă fixă, imutabilă; în deploy, contul care instalează) | să numească aplicația o singură dată (`setApplication`) | să emită, să lege serii, să retragă, să transfere certificate, să schimbe aplicația |
| `application` (`EnergyApplication`) | `mint`, `bindSerial` | să transfere sau să retragă certificatele altora; să modifice o serie deja legată |
| deținătorul unui certificat sau o adresă aprobată de el | transfer, aprobare, `retire` | să mute sau să aprobe un certificat retras; să schimbe datele certificatului |

**Ce ține minte (stare).**
- administratorul (imutabil), aplicația (setată o dată), constanta `MAX_SERIAL_LENGTH` = 128;
- pentru fiecare certificat: familia, cantitatea, tipul de program (de exemplu REC, GO, VCU, ca hash), registrul și seria (dacă există), înregistrarea PoV a emiterii (GRO) sau a legării seriei (CLE legat), consumarea ETT din care provine (CLE), primul proprietar, momentul emiterii, datele de retragere (dacă, când, de cine, cu ce referință);
- tabela cheie de serie → certificat (unicitatea în ambele familii);
- contoare: total certificate, total retrase și, pe familie, număr, număr retrase, cantitate totală, cantitate retrasă.

**Familiile, pe scurt.**

| | CLE | GRO |
|---|---|---|
| Cantitate | 100 (unități ETT consumate = 1 MWh) | tone întregi de CO2 |
| Serie la emitere | niciodată | obligatorie |
| Serie mai târziu | o dată, prin `bindSerial`, după PASS PoV | nu (are deja) |
| Proveniență | `sourceConsumptionId` (consumarea din `EnergyLedger`) | `recordId` (înregistrarea PoV) |
| Tip de program | declarat de producător din lista albă; confirmat de atestator la legarea seriei | atestat la emitere |

### Funcții care schimbă starea

#### `setApplication(application)`
- **Cine o poate apela:** doar `admin`.
- **Ce face, pas cu pas:** 1. verifică apelantul; 2. verifică că aplicația nu e setată; 3. verifică adresa nenulă; 4. o salvează.
- **Când refuză (erori):** `NotAdmin`; `ApplicationAlreadySet`; `ZeroAddress`.
- **Ce evenimente emite:** `ApplicationSet`.
- **De reținut:** o singură dată, ireversibil. Până atunci (sau dacă adresa nu are cod), toate registrele sunt tratate ca format liber.

#### `mint(to, params)`
- **Cine o poate apela:** doar aplicația.
- **Ce face, pas cu pas:**
  1. verifică apelantul, destinatarul nenul, cantitatea > 0, cantitatea sub 2^128 și id-ul consumării sub 2^64;
  2. verifică faptul că registrul și seria sunt fie ambele prezente, fie ambele absente; lungimea seriei ≤ 128; seria canonică (dacă există registru);
  3. citește formatul registrului din aplicație și verifică potrivirea seriei;
  4. pentru CLE: cere consumare nenulă, fără înregistrare PoV, fără serie; pentru GRO: cere înregistrare PoV, fără consumare, cu serie; altă familie este refuzată;
  5. alocă id-ul următor; dacă are serie, verifică și ocupă cheia seriei;
  6. scrie datele certificatului și actualizează contoarele familiei;
  7. creează tokenul cu `_mint` (fără apel `onERC721Received` către destinatar).
- **Când refuză (erori):** `NotApplication`; `ZeroAddress`; `ZeroQuantity`; `ValueOutOfRange`; `RegistryReferenceIncomplete` (doar registru sau doar serie); `SerialTooLong`; `SerialNotCanonical`; `SerialFormatMismatch`; `InvalidProvenance` (combinație greșită consumare/înregistrare pentru familie); `RegistryReferenceNotAllowed` (CLE cu serie); `RegistryReferenceRequired` (GRO fără serie); `InvalidFamily`; `SerialAlreadyUsed` (cheia seriei e deja ocupată de alt certificat).
- **Ce evenimente emite:** `CertificateMinted` (și `Transfer` standard ERC-721).
- **De reținut:** pentru CLE nu se poate „declara” o serie: singurul drum este `bindSerial`. Contractul verifică din nou formatul și unicitatea chiar dacă aplicația le-a verificat deja (apărare în adâncime).

#### `bindSerial(tokenId, registryId, serial, bindRecordId)`
- **Cine o poate apela:** doar aplicația.
- **Ce face, pas cu pas:**
  1. verifică apelantul și că tokenul există;
  2. verifică: este CLE, nu are deja serie, nu este retras, înregistrarea de legare e nenulă;
  3. verifică registru nenul și serie nevidă, lungime ≤ 128, serie canonică, potrivire cu formatul registrului;
  4. verifică și ocupă cheia seriei;
  5. scrie registrul, seria și înregistrarea de legare pe certificat.
- **Când refuză (erori):** `NotApplication`; `ERC721NonexistentToken` (token inexistent); `NotCLE`; `SerialAlreadyBound`; `CertificateIsRetired`; `ZeroRecordId`; `RegistryReferenceIncomplete`; `SerialTooLong`; `SerialNotCanonical`; `SerialFormatMismatch`; `SerialAlreadyUsed`.
- **Ce evenimente emite:** `SerialBound`.
- **De reținut:** se face o singură dată pe certificat; seria, odată pusă, nu se mai schimbă. Tipul de program al certificatului nu se modifică la legare.

#### `retire(tokenId, retirementRef)`
- **Cine o poate apela:** proprietarul tokenului, adresa aprobată pentru acel token sau un operator aprobat pentru toate tokenurile proprietarului.
- **Ce face, pas cu pas:**
  1. verifică existența tokenului și autorizarea apelantului;
  2. verifică că nu e deja retras și că referința de retragere e nenulă;
  3. șterge aprobarea individuală a tokenului (fără eveniment `Approval`);
  4. marchează certificatul retras, cu referința, momentul și cine l-a retras;
  5. actualizează contoarele de retragere (total, pe familie, cantitate pe familie).
- **Când refuză (erori):** `ERC721NonexistentToken`; `ERC721InsufficientApproval` (apelant neautorizat); `CertificateRetiredAlready`; `ZeroReference`.
- **Ce evenimente emite:** `CertificateRetired`.
- **De reținut:** retragerea e definitivă. Certificatul nu se arde: rămâne în proprietatea aceluiași deținător, ca dovadă publică. Seria lui rămâne ocupată pentru totdeauna. Retragerea nu depinde de pauza aplicației.

#### Funcții ERC-721 moștenite: `transferFrom`, `safeTransferFrom` (două variante), `approve`, `setApprovalForAll`
- **Cine le poate apela:** proprietarul sau o adresă/un operator aprobat (pentru `approve`: proprietarul sau operatorul).
- **Ce face, pas cu pas:** comportamentul standard OpenZeppelin ERC-721 (versiunea 5), cu două adăugiri: orice mutare a unui certificat retras este refuzată (verificare în `_update`), iar o aprobare nouă (nenulă) pe un certificat retras este refuzată (verificare în `_approve`). `safeTransferFrom` apelează `onERC721Received` la destinatar dacă acesta e contract.
- **Când refuză (erori):** `CertificateIsRetired` pentru un certificat retras; erorile standard OpenZeppelin (`ERC721NonexistentToken`, `ERC721InsufficientApproval`, `ERC721IncorrectOwner`, `ERC721InvalidReceiver`, `ERC721InvalidApprover`, `ERC721InvalidOperator`).
- **Ce evenimente emite:** `Transfer`, `Approval`, `ApprovalForAll`.
- **De reținut:** transferurile nu au comision și nu pot fi oprite (contractul nu are pauză). `setApprovalForAll` funcționează și pentru un proprietar cu certificate retrase, dar nu permite mutarea lor.

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `MAX_SERIAL_LENGTH()` | 128: lungimea maximă a unei serii, în octeți. |
| `admin()` | Adresa fixă care a putut numi aplicația. |
| `application()` | Contractul de aplicație. |
| `getCertificate(tokenId)` | Toate datele certificatului; refuză (`ERC721NonexistentToken`) pentru un token inexistent. |
| `isRetired(tokenId)` | Dacă certificatul e retras (fals și pentru un token inexistent). |
| `serialUsed(registryId, serial)` | Dacă un certificat (orice familie, retras sau nu) deține cheia acestei serii. |
| `tokenOfSerial(registryId, serial)` | Tokenul care deține cheia seriei, sau 0; scrierea efectiv stocată se vede în `getCertificate`. |
| `isCanonicalSerial(serial)` | Dacă seria e în scriere canonică (fără verificarea lungimii). |
| `serialKey(registryId, serial)` | `keccak256(abi.encode(registryId, keccak256(S)))`, cu S fără cratime în formatele 0 și 1 și cu cratime în formatul n ≥ 2; nu verifică canonicitatea sau formatul. Este `view` pentru că citește formatul din aplicație. |
| `registryFormatOf(registryId)` | Formatul registrului citit din aplicație (0 cât timp aplicația nu e setată). |
| `certificateCount()` | Câte certificate s-au emis (cel mai mare id; id-urile încep de la 1). |
| `retiredCount()` | Câte certificate s-au retras. |
| `countOf(family)` | Câte certificate are o familie. |
| `retiredCountOf(family)` | Câte certificate ale familiei sunt retrase. |
| `quantityOf(family)` | Suma cantităților familiei (inclusiv retrase). |
| `retiredQuantityOf(family)` | Suma cantităților retrase ale familiei. |
| `balanceOf`, `ownerOf`, `getApproved`, `isApprovedForAll`, `name`, `symbol`, `tokenURI`, `supportsInterface` | Funcțiile standard ERC-721. `name` = „EDMA Energy Certificate”, `symbol` = „EDMA-CERT”; `tokenURI` întoarce șir gol (nu există URI de bază). |

Familiile (`Family`): `NONE` (0), `CLE` (1), `GRO` (2).

### Evenimente

| Eveniment | Când apare |
|---|---|
| `ApplicationSet` | Administratorul a numit aplicația. |
| `CertificateMinted` | S-a emis un certificat (id, destinatar, familie, cantitate, program, registru, serie, înregistrare PoV, consumare ETT). |
| `SerialBound` | S-a legat o serie de un CLE. Aplicația emite în aceeași tranzacție propriul eveniment, `CLESerialBound`, cu alt format. |
| `CertificateRetired` | Un certificat a fost retras (id, proprietar, cine l-a retras, familie, cantitate, referință). |
| `Transfer`, `Approval`, `ApprovalForAll` | Evenimentele standard ERC-721 (emitere, transfer, aprobări). |

### Limite și lucruri de știut
- Nu are pauză și nu are funcție de ardere. Certificatele circulă și se retrag și când aplicația e în pauză.
- O pereche (registru, serie) aparține cel mult unui certificat, din oricare familie, pentru totdeauna; retragerea nu o eliberează. Poarta PoV singură nu ar garanta asta, pentru că emiterea GRO și legarea CLE au scopuri (purpose) diferite, deci chei de unicitate diferite în poartă.
- Singurul apel extern este citirea formatului din aplicație. Dacă aplicația are cod și citirea eșuează, operația eșuează (nu se trece la altă cheie).
- Trei registre cu id-uri diferite pentru aceeași instituție ar fi trei spații de chei; lista albă din aplicație există ca să prevină asta.
- Revocarea înregistrării PoV a unui GRO sau a unei legări nu atinge certificatul sau seria (nu există clawback, O-17).

---

## EnergyApplication
**Fișier:** `src/energy/EnergyApplication.sol` (interfață: `src/interfaces/IEnergyApplication.sol`) · **Lanț:** L2 (EDMA) · **Upgradabil:** nu

**La ce folosește.** Este contractul central al fluxului de energie și singura intrare prin care se creează active de energie. Ține registrul de dispozitive, primește ferestrele de contor și cererile de carbon, le verifică prin PoV și, la PASS, comandă emiterea de unități ETT sau de certificate. Permite producătorilor să transforme 100 de unități ETT într-un certificat CLE și permite legarea verificată a unei serii de registru de un CLE. Nimeni, nici administratorul, nu poate emite fără verificare.

**Cum se leagă de restul.**
- Apelează `PoVGate.verify` (pentru ferestre, cereri de carbon, legări de serii); poarta leagă fiecare atestare de acest contract ca „consumer”, deci semnăturile făcute pentru el nu pot fi folosite prin alt consumer.
- Citește din `PoVRegistry` (`getSchema`) când administratorul alege o schemă; adresa registrului o ia din poartă la instalare.
- Apelează `EnergyLedger.mint`, `EnergyLedger.consume`, `EnergyLedger.entryCount`.
- Apelează `EnergyCertificate.mint`, `bindSerial`, `getCertificate`, `tokenOfSerial`; certificatul îi citește înapoi `registryFormat`.
- Este apelat de: operator (dispozitive), administrator (configurare), pauzator, producători (`mintCLE`) și oricine trimite dovezi (`submitMeterWindow`, `submitCarbonClaim`, `bindSerial`).
- La deploy: registrul și certificatul o numesc aplicație, `PoVRegistry.setConsumer` o înregistrează ca consumer al aplicației PoV de energie, i se setează cele trei scheme, registrele permise (implicit `I-REC`, `VERRA`, `GOLD-STANDARD`) și programele permise (implicit `REC`, `I-REC`, `GO`), iar `OPERATOR_ROLE` și `PAUSER_ROLE` se dau operatorului, respectiv gardianului. Scriptul nu setează niciun format de registru.

**Roluri și cine le deține.**

| Rol | Ce poate face | Ce NU poate face |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (un singur deținător; în producție multisig, după predare în doi pași) | `setMeterSchema`, `setCarbonSchema`, `setSerialBindSchema`, `setRegistryAllowed`, `setRegistryFormat` (până la prima serie a registrului), `setEnergyProgramme`, `unpause`, acordă și revocă `OPERATOR_ROLE` și `PAUSER_ROLE`, predă rolul de admin | să emită ETT sau certificate; să renunțe la rol sau să-l dea adresei zero; să aleagă o schemă care nu e activă, globală și de tipul corect; să schimbe producătorul unui dispozitiv |
| `OPERATOR_ROLE` (operatorul) | `registerDevice`, `retireDevice`, `setDeviceMaxPower` | să emită; să reactiveze un dispozitiv retras; să schimbe producătorul; să facă înlocuiri care se suprapun în timp |
| `PAUSER_ROLE` (gardianul) | `pause` | `unpause` (doar administratorul) |
| oricine | `submitMeterWindow`, `submitCarbonClaim`, `bindSerial` | să aleagă destinatarul unităților (merg mereu la producătorul înregistrat) sau să modifice ce au semnat atestatorii |
| producătorul (orice adresă cu sold ETT) | `mintCLE` din propriul sold | să consume soldul altcuiva |

**Ce ține minte (stare).**
- Imutabile: poarta, registrul PoV, `EnergyLedger`, `EnergyCertificate`, `appId` (aplicația PoV), lungimea maximă a seriei (citită din certificat).
- Cele trei scheme active: fereastră de contor, cerere de carbon, legare de serie.
- Liste albe: registre permise, programe de energie permise; formatul fiecărui registru; câte serii s-au folosit pe fiecare registru (`registrySerialsUsed`).
- Total ETT consumat pentru CLE (`ettConsumedForCLE`).
- Dispozitivele: producător, fișier de dispozitiv (`metadataHash`), putere maximă, momentul înregistrării, `validFrom`, `validUntil`, predecesor și succesor, numărul de ferestre, total kWh, prima și ultima fereastră în timp; lista tuturor dispozitivelor și lista pe producător; fișier de dispozitiv → ultimul dispozitiv care l-a purtat.
- Pentru fiecare dispozitiv, ferestrele emise ca listă dublu înlănțuită ordonată după început, cu cheia = id-ul intrării din `EnergyLedger`.
- Pentru fiecare GRO: proiectul, anul (vintage), hash-ul dovezii (`povHash`), înregistrarea PoV, beneficiarul.

**Constante.**

| Constantă | Valoare | Sens |
|---|---|---|
| `KWH_PER_ETT` | 10 | kWh pe unitate ETT (verificat la instalare că e egal cu `KWH_PER_UNIT` din registru) |
| `ETT_PER_CLE` | 100 | unități ETT consumate pe certificat CLE (1 MWh) |
| `MAX_CLE_PER_CALL` | 50 | maxim CLE pe un apel `mintCLE` (sub 8.000.000 gaz) |
| `MAX_WINDOW_SECONDS` | 31 zile (2.678.400 s) | lungimea maximă a unei ferestre |
| `MAX_VALID_FROM_LEAD` | 1 zi (86.400 s) | cât de mult în viitor poate fi `validFrom` la înregistrare |
| `WATT_SECONDS_PER_KWH` | 3.600.000 | wați-secundă într-un kWh |
| `MAX_DEFAULT_ADMIN_DELAY` | 30 zile | întârzierea maximă la predarea rolului de admin |
| `METER_WINDOW_FACT_TYPE` | `keccak256("METER_WINDOW")` | tipul de fapt al ferestrei |
| `ETT_MINT_PURPOSE` | `keccak256("ETT_MINT")` | scopul schemei de fereastră |
| `REGISTRY_SERIAL_FACT_TYPE` | `keccak256("REGISTRY_SERIAL")` | tipul de fapt al seriei |
| `GRO_ISSUE_PURPOSE` | `keccak256("GRO_ISSUE")` | scopul schemei de carbon |
| `CLE_BIND_PURPOSE` | `keccak256("CLE_BIND")` | scopul schemei de legare |
| `CLE_MINT_REASON` | `keccak256("CLE_MINT")` | motivul consumării în registru |
| `OPERATOR_ROLE`, `PAUSER_ROLE` | `keccak256("OPERATOR_ROLE")`, `keccak256("PAUSER_ROLE")` | rolurile |

**Ce semnează atestatorii (cererile PoV construite de contract).** Cel care trimite dă doar datele evenimentului, hash-ul dovezii (`povHash`) și atestările; aplicația, subiectul, schema și fact hash-ul le construiește contractul.

| Cerere | Subiect (ce se semnează) | Fact hash (cheia de unicitate în poartă) |
|---|---|---|
| Fereastră de contor | `keccak256(abi.encode("METER_WINDOW", deviceId, producer, windowStart, windowEnd, kWh))` | `keccak256(abi.encode(deviceId, windowStart, windowEnd))` |
| Cerere de carbon | `keccak256(abi.encode("CARBON", projectId, vintage, registryId, keccak256(serial), tCO2Amount, beneficiary, programmeType))` | `keccak256(abi.encode(registryId, keccak256(S)))` |
| Legare de serie | `keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(serial), programmeType))` | același ca la carbon |

S este seria fără cratime (formatele 0 și 1) sau cu cratime (format n ≥ 2). Subiectul conține seria exact cum a fost trimisă. kWh și producătorul sunt în subiect (atestatorii semnează cât și cui), dar nu în fact hash, deci o fereastră emisă nu mai poate fi revendicată cu altă citire sau pentru alt producător.

### Funcții care schimbă starea

#### `setMeterSchema(schemaId)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:**
  1. verifică schema: nenulă; citește schema din `PoVRegistry` pentru `appId`; trebuie să fie activă, globală, cu tipul de fapt `METER_WINDOW` și scopul `ETT_MINT`;
  2. salvează schema.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroSchemaId`; `SchemaNotActive` (și o schemă inexistentă apare ca inactivă); `SchemaMismatch`.
- **Ce evenimente emite:** `MeterSchemaSet`.
- **De reținut:** se poate schimba de câte ori e nevoie (schemele din registru sunt imutabile; schimbarea rolurilor atestatorilor sau a vechimii maxime cere o schemă nouă). Condiția de tip și scop fix garantează că o schemă nouă nu deschide un al doilea spațiu de chei pentru aceeași fereastră. Rolurile cerute, numărul de atestări și fereastra de prospețime aparțin schemei, nu acestui contract.

#### `setCarbonSchema(schemaId)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** ca `setMeterSchema`, cu tipul `REGISTRY_SERIAL` și scopul `GRO_ISSUE`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroSchemaId`; `SchemaNotActive`; `SchemaMismatch`.
- **Ce evenimente emite:** `CarbonSchemaSet`.

#### `setSerialBindSchema(schemaId)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** ca `setMeterSchema`, cu tipul `REGISTRY_SERIAL` și scopul `CLE_BIND`.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroSchemaId`; `SchemaNotActive`; `SchemaMismatch`.
- **Ce evenimente emite:** `SerialBindSchemaSet`.

#### `setRegistryAllowed(registryId, allowed)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** 1. refuză id-ul zero; 2. pune sau scoate registrul de pe lista albă.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroRegistryId`.
- **Ce evenimente emite:** `RegistryAllowedSet`.
- **De reținut:** un registru trebuie să aibă un singur id; contractul nu poate verifica asta. Scoaterea de pe listă oprește seriile noi; certificatele existente își păstrează seria.

#### `setRegistryFormat(registryId, fieldCount)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:**
  1. refuză id-ul zero;
  2. refuză dacă registrul a avut deja o serie folosită (`registrySerialsUsed` ≠ 0: un GRO emis sau un CLE legat);
  3. refuză un format pe care nicio serie nu-l poate îndeplini: n câmpuri cer cel puțin 2n − 1 octeți, deci peste (128 + 1) / 2 = 64 câmpuri;
  4. salvează formatul (0 liber, 1 fără cratimă, n ≥ 2 exact n câmpuri).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroRegistryId`; `RegistryFormatLocked`; `RegistryFormatUnsatisfiable(fieldCount, 64)`.
- **Ce evenimente emite:** `RegistryFormatSet`.
- **De reținut:** formatul se blochează după prima serie, pentru că cheile și fact hash-urile deja scrise nu s-ar mai potrivi. Este independent de lista albă (trebuie setate ambele). Regula de operare: formatul se setează înainte de prima serie (O-32). Valorile acceptate sunt 0–64; 64 de câmpuri de câte un caracter fac exact 127 de octeți, sub limita de 128.

#### `setEnergyProgramme(programmeType, allowed)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** 1. refuză valoarea zero; 2. pune sau scoate programul de pe lista programelor de energie permise pe un CLE.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroProgrammeType`.
- **Ce evenimente emite:** `EnergyProgrammeSet`.
- **De reținut:** administratorul trebuie să pună aici doar programe de atribute de energie (REC, GO, I-REC…), niciodată programe de carbon; contractul nu poate verifica. Zero („fără etichetă”) e mereu acceptat la `mintCLE`. Scoaterea unui program oprește CLE-urile noi cu acea etichetă; cele existente o păstrează.

#### `pause()`
- **Cine o poate apela:** `PAUSER_ROLE`.
- **Ce face, pas cu pas:** pune contractul în pauză.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `EnforcedPause` (deja în pauză).
- **Ce evenimente emite:** `Paused`.
- **De reținut:** în pauză refuză `submitMeterWindow`, `mintCLE`, `bindSerial`, `submitCarbonClaim`. Configurarea, operațiile pe dispozitive, transferurile și retragerile de certificate continuă.

#### `unpause()`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE` (nu și pauzatorul).
- **Ce face, pas cu pas:** scoate contractul din pauză.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ExpectedPause` (nu era în pauză).
- **Ce evenimente emite:** `Unpaused`.

#### `registerDevice(deviceId, producer, metadataHash, maxPowerWatts, validFrom, replaces)`
- **Cine o poate apela:** `OPERATOR_ROLE`.
- **Ce face, pas cu pas:**
  1. verifică câmpurile nenule: dispozitiv, producător, fișier de dispozitiv, putere maximă, `validFrom`;
  2. verifică `validFrom` ≤ acum + 1 zi;
  3. verifică că id-ul dispozitivului nu există;
  4. dacă fișierul de dispozitiv a mai fost purtat: refuză dacă purtătorul e încă în serviciu; altfel înregistrarea este automat o înlocuire a acelui dispozitiv (`replaces` trebuie să fie zero sau exact acel dispozitiv; dacă e zero, se completează);
  5. dacă există predecesor: acesta trebuie să existe, să fie retras, să nu aibă deja succesor, iar `validFrom` al noului dispozitiv ≥ `validUntil` al predecesorului; se leagă predecesor ↔ succesor;
  6. salvează producătorul, fișierul, puterea, momentul înregistrării, `validFrom`; actualizează indexul fișier → dispozitiv și listele de dispozitive.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `ZeroDeviceId`; `ZeroAddress`; `ZeroMetadataHash`; `ZeroMaxPower`; `ZeroValidFrom`; `ValidFromTooLate`; `DeviceExists`; `MetadataInUse`; `ReplacesMismatch`; `DeviceNotFound` (predecesor necunoscut); `ReplacedDeviceNotRetired`; `DeviceAlreadyReplaced`; `ValidFromBeforePredecessorEnd`.
- **Ce evenimente emite:** `DeviceRegistered` (cu predecesorul efectiv înregistrat, dat sau dedus din fișier).
- **De reținut:** producătorul nu se mai poate schimba niciodată; la o înlocuire, succesorul poate avea alt producător. `validFrom` poate fi oricât de departe în trecut: contractul nu limitează asta (limită acceptată, O-24). Un fișier al cărui ultim purtător are deja succesor nu mai poate fi înregistrat. Contractul nu poate ști că două fișiere diferite descriu același contor fizic.

#### `retireDevice(deviceId, validUntil)`
- **Cine o poate apela:** `OPERATOR_ROLE`.
- **Ce face, pas cu pas:**
  1. verifică că dispozitivul există și nu e deja retras;
  2. calculează limita minimă = max(`validFrom`, sfârșitul celei mai târzii ferestre emise) și limita maximă = max(acum, `validFrom`);
  3. verifică `validUntil` între cele două;
  4. salvează `validUntil` (ireversibil).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `DeviceNotFound`; `DeviceIsRetired`; `InvalidValidUntil`.
- **Ce evenimente emite:** `DeviceRetired`.
- **De reținut:** nu există reactivare și nici suspendare temporară. Ferestrele din interiorul intervalului pot fi trimise și după retragere; nimic care se termină după `validUntil` nu mai poate fi emis. Un dispozitiv înregistrat din greșeală cu `validFrom` în viitor se retrage cu `validUntil` = `validFrom` (interval gol). Pentru oprirea imediată a unei chei de contor compromise: suspendarea atestatorului în `PoVRegistry` sau pauza contractului.

#### `setDeviceMaxPower(deviceId, maxPowerWatts)`
- **Cine o poate apela:** `OPERATOR_ROLE`.
- **Ce face, pas cu pas:** 1. verifică dispozitivul existent și neretras; 2. verifică puterea nenulă; 3. o salvează.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `DeviceNotFound`; `DeviceIsRetired`; `ZeroMaxPower`.
- **Ce evenimente emite:** `DeviceMaxPowerSet`.
- **De reținut:** se aplică ferestrelor trimise de acum înainte (inclusiv ferestrelor vechi încă netrimise); ferestrele emise nu se reexaminează.

#### `submitMeterWindow(deviceId, windowStart, windowEnd, kWh, prevEntryId, povHash, attestations)`
- **Cine o poate apela:** oricine; unitățile merg mereu la producătorul înregistrat al dispozitivului.
- **Ce face, pas cu pas:**
  1. protecție la reentrancy și verificarea pauzei;
  2. dispozitivul trebuie să existe;
  3. fereastra: sfârșit > început; durată ≤ 31 de zile; sfârșitul nu e în viitor; începutul ≥ `validFrom`; pentru un dispozitiv retras, sfârșitul ≤ `validUntil`;
  4. kWh: nenul, multiplu de 10, și kWh ≤ (putere maximă × secunde) / 3.600.000 (rotunjit în jos);
  5. schema de fereastră trebuie să fie configurată;
  6. verifică indiciul (`prevEntryId`) și suprapunerea cu cei doi vecini din lista ordonată;
  7. dacă fereastra este identică cu cea a intrării din indiciu: emite `MeterWindowRejected` cu `FAIL_DUPLICATE` și motivul `"E_WINDOW_ALREADY_MINTED"` și se oprește fără a apela poarta;
  8. construiește cererea (subiect cu producătorul înregistrat, fact hash) și apelează `PoVGate.verify`;
  9. dacă rezultatul nu e PASS: emite `MeterWindowRejected` cu rezultatul și motivul porții și întoarce `minted = false` fără revert;
  10. la PASS: cere un id de înregistrare nenul; inserează fereastra în listă cu id-ul viitoarei intrări din registru; crește numărul de ferestre și totalul kWh al dispozitivului;
  11. apelează `EnergyLedger.mint`, verifică că id-ul primit e cel așteptat;
  12. emite `MeterWindowMinted` și întoarce `(true, PASS, entryId)`.
- **Când refuză (erori):** `ReentrancyGuardReentrantCall`; `EnforcedPause`; `DeviceNotFound`; `InvalidWindow`; `WindowTooLong`; `WindowNotEnded`; `WindowBeforeValidFrom`; `WindowAfterValidUntil`; `ZeroKWh`; `KWhNotMultipleOfTen`; `ReadingAboveCapacity`; `SchemaNotConfigured`; `InvalidWindowHint` (indiciu greșit sau învechit, inclusiv o intrare a altui dispozitiv); `WindowOverlap`; erorile porții (de exemplu `GatePaused`, `NotConsumer`, `TooManyAttestations`); `GatePassWithoutRecord`; `LedgerOutOfSync`; erorile registrului (în practică imposibile).
- **Ce evenimente emite:** `MeterWindowMinted` la succes; `MeterWindowRejected` la respingere fără revert (duplicat sau rezultat non-PASS al porții); plus `ETTMinted` din registru și evenimentele porții.
- **De reținut:**
  - Exact 1 ETT la 10 kWh; nimic nu se rotunjește și nimic nu se reportează. Atestatorii trebuie să semneze citiri în zeci întregi.
  - Ferestrele aceluiași dispozitiv nu se suprapun niciodată, indiferent de ordinea trimiterii; ferestrele care doar se ating la capăt sau au goluri între ele sunt permise, iar o fereastră mai veche poate fi emisă după una mai nouă.
  - Indiciul `prevEntryId` = intrarea dispozitivului cu cel mai mare început ≤ începutul noii ferestre (0 dacă nu există). Se obține off-chain cu `findWindowHint`. Dacă între timp s-a emis altă fereastră, indiciul poate deveni greșit; tranzacția eșuează și se retrimite.
  - Duplicatul exact (cu indiciul corect) e răspuns de aplicație, nu de poartă, chiar și cu altă citire sau orice atestări: nu se modifică nimic în poartă și contoarele de eșec ale atestatorilor nu cresc (remediu F4). Un duplicat cu indiciu greșit dă revert.
  - Un rezultat non-PASS nu schimbă nimic în aplicație, registru sau certificate. Dacă emiterea în registru eșuează, tranzacția întreagă se anulează, inclusiv PASS-ul din poartă.
  - Puterea maximă și `validFrom` limitează ce poate emite o cheie de contor compromisă: producția nominală de la `validFrom` până acum.

#### `submitCarbonClaim(beneficiary, tCO2Amount, programmeType, registryId, serial, projectId, vintage, povHash, attestations)`
- **Cine o poate apela:** oricine; certificatul merge la beneficiarul semnat de atestatori.
- **Ce face, pas cu pas:**
  1. reentrancy și pauză;
  2. beneficiar nenul, cantitate nenulă, registru nenul;
  3. verificarea seriei: registru pe lista albă, serie nevidă, ≤ 128 octeți, canonică, potrivită formatului registrului, cheia ei neocupată de niciun certificat (întreabă `EnergyCertificate.tokenOfSerial`);
  4. schema de carbon trebuie să fie configurată;
  5. construiește cererea și apelează `PoVGate.verify`;
  6. dacă nu e PASS: emite `CarbonClaimRejected` și întoarce `issued = false` fără revert;
  7. la PASS: cere id de înregistrare nenul; crește `registrySerialsUsed` pentru registru (ceea ce blochează formatul), apoi apelează `EnergyCertificate.mint` pentru un GRO cu cantitatea = tone, programul, registrul, seria și înregistrarea;
  8. salvează datele GRO (proiect, vintage, `povHash`, înregistrare, beneficiar) sub id-ul întors de `mint`: singura scriere de stare după apelul extern, sigură pentru că toate intrările sunt `nonReentrant`, certificatul e fixat la instalare și emite cu `_mint` simplu (fără apel `onERC721Received` către destinatar);
  9. emite `CarbonCertificateIssued`, întoarce `(true, PASS, tokenId)`.
- **De reținut despre `programmeType`:** e semnat de atestatori (face parte din subiect), dar, spre deosebire de `mintCLE`, nu e verificat față de lista albă a programelor de energie (`setEnergyProgramme`). Alegere deliberată (D-31): lista e pentru etichetele declarate pe un CLE, iar eticheta unui GRO e un program de carbon (de exemplu VCU) confirmat de atestatorul registrului. Eticheta unui GRO e deci exact cea semnată, inclusiv una inventată.
- **Când refuză (erori):** `ReentrancyGuardReentrantCall`; `EnforcedPause`; `ZeroAddress`; `ZeroAmount`; `ZeroRegistryId`; `RegistryNotAllowed`; `EmptySerial`; `SerialTooLong`; `SerialNotCanonical`; `SerialFormatMismatch`; `SerialAlreadyUsed`; `SchemaNotConfigured`; erorile porții; `GatePassWithoutRecord`; erorile certificatului (de exemplu `ValueOutOfRange` pentru o cantitate ≥ 2^128).
- **Ce evenimente emite:** `CarbonCertificateIssued` sau `CarbonClaimRejected`; plus `CertificateMinted` și `Transfer` din certificat.
- **De reținut:** un singur certificat GRO pe serie, cu N tone întregi (decizia D-13 amendată); deținătorul nu poate retrage doar o parte. Programul, cantitatea și beneficiarul sunt în subiect, deci cine trimite nu le poate schimba (orice altă valoare dă `FAIL_SIG`). `projectId`, `vintage` și `povHash` nu sunt verificate de contract (pot fi zero); sunt doar semnate. Evenimentul de respingere conține hash-ul scrierii trimise, nu hash-ul cheii (limită acceptată, §17.6 punctul 11).

#### `mintCLE(count, programmeType)`
- **Cine o poate apela:** orice adresă cu sold ETT suficient (de obicei producătorul).
- **Ce face, pas cu pas:**
  1. reentrancy și pauză;
  2. `count` între 1 și 50;
  3. programul trebuie să fie zero sau un program de energie permis;
  4. calculează unitățile (100 × `count`), le adaugă la `ettConsumedForCLE` și cere `EnergyLedger.consume` din soldul apelantului cu motivul `CLE_MINT`;
  5. emite `count` certificate CLE apelantului, fiecare cu cantitatea 100, programul declarat, fără serie, cu trimitere la aceeași consumare;
  6. emite `CLEMinted`.
- **Când refuză (erori):** `ReentrancyGuardReentrantCall`; `EnforcedPause`; `InvalidCount`; `ProgrammeNotAllowed`; `InsufficientBalance` (din registru).
- **Ce evenimente emite:** `CLEMinted`; plus `ETTConsumed`, `CertificateMinted` și `Transfer` pentru fiecare certificat.
- **De reținut:** nu implică poarta PoV (dovada e deja în ETT), deci funcționează și când poarta e în pauză. Id-urile certificatelor sunt consecutive de la `firstTokenId`. Eticheta de program este doar declarată până la legarea unei serii.

#### `bindSerial(tokenId, registryId, serial, povHash, attestations)`
- **Cine o poate apela:** oricine; rezultatul depinde doar de atestări.
- **Ce face, pas cu pas:**
  1. reentrancy și pauză; registru nenul;
  2. citește certificatul: trebuie să existe, să fie CLE, fără serie, neretras; reține eticheta de program a certificatului;
  3. verificarea seriei (ca la carbon: listă albă, lungime, canonic, format, cheie neocupată în ambele familii);
  4. schema de legare trebuie să fie configurată;
  5. construiește cererea (subiect cu token, registru, serie, program) și apelează `PoVGate.verify`;
  6. dacă nu e PASS: emite `SerialBindRejected`, întoarce `bound = false` fără revert;
  7. la PASS: cere id de înregistrare nenul; crește `registrySerialsUsed`, apoi apelează `EnergyCertificate.bindSerial` (care reverifică totul și scrie seria; dacă eșuează, se anulează și creșterea, odată cu PASS-ul);
  8. emite `CLESerialBound`.
- **Când refuză (erori):** `ReentrancyGuardReentrantCall`; `EnforcedPause`; `ZeroRegistryId`; `ERC721NonexistentToken`; `NotCLE`; `SerialAlreadyBound`; `CertificateIsRetired`; `RegistryNotAllowed`; `EmptySerial`; `SerialTooLong`; `SerialNotCanonical`; `SerialFormatMismatch`; `SerialAlreadyUsed`; `SchemaNotConfigured`; erorile porții; `GatePassWithoutRecord`; erorile certificatului.
- **Ce evenimente emite:** `CLESerialBound` sau `SerialBindRejected`; plus `SerialBound` din certificat.
- **De reținut:** pentru că eticheta certificatului e în subiect, atestările făcute pentru o serie a altui program nu se potrivesc (`FAIL_SIG`); un CLE legat are deci o etichetă confirmată. Legarea nu schimbă eticheta. Fact hash-ul e același ca la carbon, dar scopul diferă, deci în poartă sunt chei diferite; unicitatea între familii o asigură certificatul.

#### Funcții moștenite de administrare (OpenZeppelin `AccessControlDefaultAdminRules` 5.x, cu modificări)

#### `grantRole(role, account)` / `revokeRole(role, account)`
- **Cine o poate apela:** administratorul rolului; pentru `OPERATOR_ROLE` și `PAUSER_ROLE` acesta este `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** acordă sau revocă rolul.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `AccessControlEnforcedDefaultAdminRules` dacă se încearcă direct pe `DEFAULT_ADMIN_ROLE`.
- **Ce evenimente emite:** `RoleGranted` / `RoleRevoked`.
- **De reținut:** acordarea rolurilor nu are întârziere (limită acceptată, §17.6 punctul 4).

#### `renounceRole(role, account)`
- **Cine o poate apela:** deținătorul rolului, pentru el însuși.
- **Ce face, pas cu pas:** refuză pentru `DEFAULT_ADMIN_ROLE`; altfel renunță la rol.
- **Când refuză (erori):** `DefaultAdminRequired` (rolul de admin nu poate fi abandonat); `AccessControlBadConfirmation` (adresa nu e a apelantului).
- **Ce evenimente emite:** `RoleRevoked`.

#### `beginDefaultAdminTransfer(newAdmin)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** refuză adresa zero; programează predarea către noul administrator, acceptabilă după întârzierea curentă.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `DefaultAdminRequired`.
- **Ce evenimente emite:** `DefaultAdminTransferScheduled` (și `DefaultAdminTransferCanceled` dacă înlocuiește o predare în curs).

#### `cancelDefaultAdminTransfer()`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** anulează predarea în curs.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`.
- **Ce evenimente emite:** `DefaultAdminTransferCanceled` (dacă exista una).

#### `acceptDefaultAdminTransfer()`
- **Cine o poate apela:** noul administrator desemnat, după expirarea întârzierii.
- **Ce face, pas cu pas:** verifică apelantul și termenul; mută `DEFAULT_ADMIN_ROLE` de la vechiul la noul administrator.
- **Când refuză (erori):** `AccessControlInvalidDefaultAdmin` (nu e cel desemnat); `AccessControlEnforcedDefaultAdminDelay` (întârzierea nu a trecut).
- **Ce evenimente emite:** `RoleRevoked`, `RoleGranted`.

#### `changeDefaultAdminDelay(newDelay)`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** verifică rolul; refuză o întârziere peste 30 de zile; programează noua întârziere (intrarea în vigoare urmează regulile OpenZeppelin).
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`; `DefaultAdminDelayTooLong`.
- **Ce evenimente emite:** `DefaultAdminDelayChangeScheduled` (și `DefaultAdminDelayChangeCanceled` dacă înlocuiește o schimbare în curs).
- **De reținut:** rolul se verifică înaintea limitei de 30 de zile, deci un neautorizat primește mereu eroarea de acces, oricare ar fi valoarea cerută.

#### `rollbackDefaultAdminDelay()`
- **Cine o poate apela:** `DEFAULT_ADMIN_ROLE`.
- **Ce face, pas cu pas:** anulează schimbarea de întârziere programată.
- **Când refuză (erori):** `AccessControlUnauthorizedAccount`.
- **Ce evenimente emite:** `DefaultAdminDelayChangeCanceled` (dacă exista una).

### Funcții de citire

| Funcție | Ce întoarce |
|---|---|
| `KWH_PER_ETT()`, `ETT_PER_CLE()`, `MAX_CLE_PER_CALL()`, `MAX_WINDOW_SECONDS()`, `MAX_VALID_FROM_LEAD()`, `WATT_SECONDS_PER_KWH()`, `MAX_DEFAULT_ADMIN_DELAY()` | Constantele: 10; 100; 50; 31 zile; 1 zi; 3.600.000; 30 zile. |
| `METER_WINDOW_FACT_TYPE()`, `ETT_MINT_PURPOSE()`, `REGISTRY_SERIAL_FACT_TYPE()`, `GRO_ISSUE_PURPOSE()`, `CLE_BIND_PURPOSE()`, `CLE_MINT_REASON()` | Hash-urile fixe de tip de fapt, scop și motiv (vezi tabelul de constante). |
| `OPERATOR_ROLE()`, `PAUSER_ROLE()`, `DEFAULT_ADMIN_ROLE()` | Identificatorii rolurilor. |
| `gate()`, `registry()`, `ledger()`, `certificate()`, `appId()` | Adresele fixe și aplicația PoV. |
| `meterSchemaId()`, `carbonSchemaId()`, `serialBindSchemaId()` | Schemele în vigoare (zero = neconfigurată). |
| `registryAllowed(registryId)` | Dacă seriile registrului sunt acceptate. |
| `registryFormat(registryId)` | Formatul seriilor registrului (0 liber, 1 fără cratimă, n câmpuri). |
| `registrySerialsUsed(registryId)` | Câte serii ale registrului s-au folosit (GRO + CLE legate); formatul se poate schimba doar cât e zero. |
| `energyProgrammeAllowed(programmeType)` | Dacă un CLE poate purta eticheta (zero e acceptat mereu, dar apare fals aici). |
| `ettConsumedForCLE()` | Unități ETT consumate prin `mintCLE`; mereu 100 × numărul de CLE. |
| `getDevice(deviceId)` | Toate datele dispozitivului, inclusiv dacă e retras și sfârșitul ultimei ferestre în timp; producător zero pentru un dispozitiv necunoscut. |
| `getWindow(deviceId, entryId)` | Fereastra intrării în lista dispozitivului (început, sfârșit, anterior, următor); totul zero dacă nu e a acestui dispozitiv. |
| `findWindowHint(deviceId, windowStart)` | Indiciul pentru `submitMeterWindow`; parcurge lista de la coadă, deci e doar pentru uz off-chain. |
| `deviceCount()`, `deviceIdAt(index)` | Numărul de dispozitive și id-ul după poziție (refuză în afara intervalului). |
| `deviceCountOf(producer)`, `deviceOfProducerAt(producer, index)` | Dispozitivele unui producător. |
| `deviceOfMetadata(metadataHash)` | Dispozitivul care poartă sau a purtat ultimul fișierul. |
| `getCarbonIssue(tokenId)` | Datele atestate ale unui GRO (proiect, vintage, `povHash`, înregistrare, beneficiar); gol pentru CLE sau token necunoscut. |
| `meterSubjectOf(...)`, `meterFactOf(...)` | Subiectul și fact hash-ul unei ferestre (pentru atestatori). |
| `carbonSubjectOf(...)`, `carbonFactOf(registryId, serial)` | Subiectul și fact hash-ul unei cereri de carbon; fact hash-ul e egal cu `EnergyCertificate.serialKey`. |
| `bindSubjectOf(...)`, `bindFactOf(registryId, serial)` | Subiectul și fact hash-ul unei legări; fact hash-ul e egal cu cel de carbon. |
| `paused()` | Dacă e în pauză. |
| `hasRole`, `getRoleAdmin`, `defaultAdmin`, `owner`, `pendingDefaultAdmin`, `defaultAdminDelay`, `pendingDefaultAdminDelay`, `defaultAdminDelayIncreaseWait`, `supportsInterface` | Funcțiile standard OpenZeppelin de roluri și predare a rolului de admin. |

### Evenimente

| Eveniment | Când apare |
|---|---|
| `DeviceRegistered` | Dispozitiv nou (cu predecesorul efectiv, dacă există). |
| `DeviceRetired` | Dispozitiv retras, cu `validUntil`. |
| `DeviceMaxPowerSet` | Puterea maximă a fost schimbată. |
| `RegistryAllowedSet` | Registru pus pe sau scos de pe lista albă. |
| `RegistryFormatSet` | Format de serie setat pentru un registru. |
| `EnergyProgrammeSet` | Program de energie permis sau scos. |
| `MeterSchemaSet`, `CarbonSchemaSet`, `SerialBindSchemaSet` | Schimbare de schemă. |
| `MeterWindowMinted` | Fereastră acceptată și unități emise. |
| `MeterWindowRejected` | Fereastră respinsă fără revert: duplicat exact (`FAIL_DUPLICATE`, `E_WINDOW_ALREADY_MINTED`) sau rezultat non-PASS al porții. |
| `CLEMinted` | Certificate CLE emise din ETT. |
| `CLESerialBound` | Serie legată de un CLE (cu eticheta confirmată). |
| `SerialBindRejected` | Legare respinsă de poartă (conține hash-ul scrierii trimise). |
| `CarbonCertificateIssued` | GRO emis. |
| `CarbonClaimRejected` | Cerere de carbon respinsă de poartă (conține hash-ul scrierii trimise). |
| `Paused`, `Unpaused` | Pauză / reluare. |
| `RoleGranted`, `RoleRevoked`, `DefaultAdminTransferScheduled`, `DefaultAdminTransferCanceled`, `DefaultAdminDelayChangeScheduled`, `DefaultAdminDelayChangeCanceled` | Evenimentele standard de roluri și predare a administrării. |

### Limite și lucruri de știut
- **Pauza aplicației** oprește cele patru intrări care creează active. Certificatele circulă și se retrag în continuare; administratorul și operatorul pot configura. **Pauza porții PoV** face ca `submitMeterWindow` (pentru o fereastră nouă), `bindSerial` și `submitCarbonClaim` să eșueze cu `GatePaused`; `mintCLE`, configurarea, răspunsul la un duplicat exact, transferurile și retragerile merg.
- **Încrederea stă în atestatori.** Cine decide atestatorii (administratorul rețelei PoV și proprietarul aplicației PoV) decide ce se poate emite. Schemele trebuie să fie globale, deci administratorul rețelei trebuie să fi aprobat fiecare cheie de atestator pentru tipul de fapt.
- **Încrederea în operator:** alege `validFrom` (nelimitat în trecut), puterea maximă și fișierul dispozitivului; poate înregistra același contor fizic sub două fișiere fără legătură (limite acceptate, §17.6 punctele 3 și 6). Limita de putere este atât de bună cât valorile introduse.
- **Fără clawback:** revocarea unei înregistrări PoV (fereastră, GRO, legare) nu șterge unitățile, certificatele sau seriile (O-17).
- **Intervale de serii suprapuse** nu sunt detectate (datoria atestatorului registrului).
- **Formatul liber** unește serii care diferă doar prin poziția cratimelor; după prima serie formatul nu se mai poate schimba. Scriptul de deploy nu setează niciun format.
- **Ce nu se poate schimba după instalare:** poarta, registrul PoV, `EnergyLedger`, `EnergyCertificate`, `appId`, constantele, producătorul fiecărui dispozitiv, un `validUntil` setat, o serie legată.
- **Admin:** predare în doi pași, cu întârziere între 0 și 30 de zile (0 permis, pentru devnet); rolul nu poate fi abandonat și nu poate ajunge la adresa zero.
- O schemă dezactivată ulterior în registru face ca poarta să răspundă `FAIL_INCOMPLETE` până când administratorul alege o schemă nouă.

---

## Fluxuri de la un capăt la altul

### 1. De la contor la unități ETT
1. Operatorul apelează `EnergyApplication.registerDevice(deviceId, producer, metadataHash, maxPowerWatts, validFrom, 0)`.
2. Contorul produce; atestatorii semnează subiectul `meterSubjectOf(deviceId, producer, start, end, kWh)` (kWh multiplu de 10).
3. Cel care trimite citește indiciul cu `findWindowHint(deviceId, start)`.
4. Apelează `submitMeterWindow(deviceId, start, end, kWh, hint, povHash, attestations)`.
5. Aplicația verifică fereastra, puterea, suprapunerea, apoi `PoVGate.verify`. La PASS inserează fereastra și apelează `EnergyLedger.mint`; producătorul primește `kWh / 10` unități (`ETTMinted`, `MeterWindowMinted`).
6. O retrimitere a aceleiași ferestre întoarce `FAIL_DUPLICATE` fără a ajunge la poartă; o fereastră suprapusă dă revert `WindowOverlap`.

### 2. De la ETT la certificat CLE legat de registru și retras
1. Producătorul are cel puțin 100 de unități (`EnergyLedger.balanceOf`).
2. Apelează `EnergyApplication.mintCLE(count, programmeType)` cu un program permis (de exemplu `REC`) sau zero; `EnergyLedger.consume` arde 100 × `count` unități, `EnergyCertificate.mint` creează certificatele CLE.
3. Opțional, după ce registrul extern a emis certificatul corespunzător, atestatorul registrului semnează `bindSubjectOf(tokenId, registryId, serial, programmeType)`; oricine apelează `EnergyApplication.bindSerial(...)`; la PASS, `EnergyCertificate.bindSerial` scrie seria, iar eticheta devine confirmată.
4. Certificatul se vinde prin `transferFrom` / `safeTransferFrom`.
5. Cumpărătorul îl retrage cu `EnergyCertificate.retire(tokenId, retirementRef)`; de acum nu se mai mișcă, iar seria rămâne ocupată.

### 3. Certificat de carbon GRO
1. Administratorul a pus registrul pe lista albă (`setRegistryAllowed`) și, dacă seriile au câmpuri fixe, i-a setat formatul (`setRegistryFormat`) înainte de prima serie.
2. Atestatorul registrului semnează `carbonSubjectOf(projectId, vintage, registryId, serial, tCO2Amount, beneficiary, programmeType)`.
3. Oricine apelează `EnergyApplication.submitCarbonClaim(...)`; aplicația verifică seria (`_checkSerial`: listă albă, canonic, format, unicitate) și cere `PoVGate.verify`.
4. La PASS, `EnergyCertificate.mint` creează un GRO cu N tone pentru beneficiar; `registrySerialsUsed` crește (formatul registrului se blochează); `getCarbonIssue` păstrează proiectul și vintage-ul.
5. O altă scriere a aceleiași serii (de exemplu cu o cratimă mutată, în format liber) dă revert `SerialAlreadyUsed` înainte de poartă.
6. Beneficiarul (sau un cumpărător) retrage certificatul cu `retire`.

### 4. Înlocuirea unui dispozitiv (schimbare de contor sau de proprietar)
1. Se trimit ultimele ferestre ale dispozitivului vechi.
2. Operatorul apelează `retireDevice(oldId, validUntil)`, cu `validUntil` ≥ sfârșitul ultimei ferestre emise și ≤ acum.
3. Operatorul apelează `registerDevice(newId, newProducer, metadataHash, maxPowerWatts, validFrom, oldId)` cu `validFrom` ≥ `validUntil` al vechiului. Dacă se refolosește același fișier de dispozitiv, legătura se face automat chiar cu `replaces` = 0.
4. Ferestrele vechiului dispozitiv din interiorul intervalului lui pot fi încă trimise; nimic de după `validUntil`. Noul dispozitiv emite doar de la `validFrom` lui. Timpul dintre cele două nu aparține niciunuia și nu poate fi emis niciodată.
