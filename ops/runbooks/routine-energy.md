# Routine: energy — devices, registries, serial formats, programmes

**Acts:** the operator (devices), the admin Safe (allow-lists, formats, schemas).
**Drill:** `test/ops/07-routine.drill.test.js` — "routine serial format", "routine device registration, retirement and hand-over".

## Register a device (operator)

`EnergyApplication.registerDevice(<deviceId>, <producer>, <metadataHash>, <maxPowerWatts>, <validFrom>, <replaces>)`

- `producer` receives the ETT and **can never be changed**; `metadataHash` = hash of the device
  file (one physical device = one device file; registering one meter under two unrelated files is
  something the chain cannot detect — never do it); `maxPowerWatts` = nameplate plus margin;
  `validFrom` = commissioning time, at most one day ahead; how far back is your responsibility
  (accepted limit: it is not bounded) — use the real commissioning date.
- `replaces` = zero for a new device.
- Re-rate: `EnergyApplication.setDeviceMaxPower(<deviceId>, <watts>)` (future windows only).

## Retire a device, hand it over (operator)

There is no temporary switch-off. Retirement is **final**:
`EnergyApplication.retireDevice(<deviceId>, <validUntil>)` with
`max(validFrom, end of last minted window) ≤ validUntil ≤ now`. Windows inside the interval can
still be submitted; nothing ending after `validUntil` ever is.

Hand-over (new owner, new meter, new device file): retire the old device, then register the
successor with `replaces = <old id>` and `validFrom ≥` the old `validUntil`. The time between the
two belongs to neither and can never be minted. Verify `EnergyApplication.getDevice(<old>).replacedBy`.

To stop a compromised **meter key** at once: suspend the attestor (`emergency-attestor-compromise.md`)
or `EnergyApplication.pause()` — not by retiring the device.

## Registries and serial formats (admin Safe)

1. Allow the registry: `EnergyApplication.setRegistryAllowed(<registryId>, true)`;
   `registryId = keccak256("registry.<NAME>")`. One registry, one id: never list two spellings.
2. **Set its serial format BEFORE its first serial**:
   `EnergyApplication.setRegistryFormat(<registryId>, <n>)` — 0 free (hyphens ignored: `AB-1-23`
   and `AB-12-3` are one serial), 1 no hyphen, n ≥ 2 exactly n−1 hyphens (hyphens count); at most
   64 (`RegistryFormatUnsatisfiable` above: no serial of 128 bytes has more fields). Once a
   serial of the registry was used (`EnergyApplication.registrySerialsUsed(<registryId>)` > 0) it
   reverts `RegistryFormatLocked` (drill).
3. Overlapping serial **ranges** are not detected on-chain: refusing them is the registry
   attestor's duty.

## Energy programmes (admin Safe)

`EnergyApplication.setEnergyProgramme(<keccak256("<NAME>")>, true|false)` — energy-attribute
programmes only (REC, GO, I-REC), never a carbon programme. A CLE's label is only declared by its
producer until a serial is bound.

## Do NOT

- Do not change a registry's format after its first serial (impossible) — plan it before.
- Do not retire a device to "pause" it.
