// Step 3: real sun position. NOAA solar calculator equations (Meeus-based; about 0.01 deg for years 1950-2050),
// see https://gml.noaa.gov/grad/solcalc/calcdetails.html. No atmospheric refraction below the horizon matters here.

const RAD = Math.PI / 180;

/** Sun elevation (deg above horizon) and azimuth (deg clockwise from north) for a UTC time at lat/lon (deg). */
export function sunPosition(utc: Date, latDeg: number, lonDeg: number): { elevation: number; azimuth: number } {
  const jd = utc.getTime() / 86400000 + 2440587.5;
  const t = (jd - 2451545) / 36525;
  const L0 = (280.46646 + t * (36000.76983 + t * 0.0003032)) % 360;
  const M = 357.52911 + t * (35999.05029 - 0.0001537 * t);
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const C = Math.sin(M * RAD) * (1.914602 - t * (0.004817 + 0.000014 * t)) + Math.sin(2 * M * RAD) * (0.019993 - 0.000101 * t) + Math.sin(3 * M * RAD) * 0.000289;
  const trueLong = L0 + C;
  const omega = 125.04 - 1934.136 * t;
  const lambda = trueLong - 0.00569 - 0.00478 * Math.sin(omega * RAD);
  const eps0 = 23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
  const eps = eps0 + 0.00256 * Math.cos(omega * RAD);
  const decl = Math.asin(Math.sin(eps * RAD) * Math.sin(lambda * RAD));
  const y = Math.tan((eps / 2) * RAD) ** 2;
  const eot = 4 / RAD * (y * Math.sin(2 * L0 * RAD) - 2 * e * Math.sin(M * RAD) + 4 * e * y * Math.sin(M * RAD) * Math.cos(2 * L0 * RAD)
    - 0.5 * y * y * Math.sin(4 * L0 * RAD) - 1.25 * e * e * Math.sin(2 * M * RAD)); // minutes
  const minutes = utc.getUTCHours() * 60 + utc.getUTCMinutes() + utc.getUTCSeconds() / 60;
  const tst = (((minutes + eot + 4 * lonDeg) % 1440) + 1440) % 1440;
  const H = (tst / 4 < 0 ? tst / 4 + 180 : tst / 4 - 180) * RAD;
  const lat = latDeg * RAD;
  const cosZ = Math.min(1, Math.max(-1, Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(H)));
  const zen = Math.acos(cosZ);
  let az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(lat) - Math.tan(decl) * Math.cos(lat)) / RAD + 180;
  az = ((az % 360) + 360) % 360;
  return { elevation: 90 - zen / RAD, azimuth: az };
}

/** Last Sunday of a month (UTC date), for the EU daylight-saving rule. */
function lastSunday(year: number, month: number): number {
  const d = new Date(Date.UTC(year, month + 1, 0));
  return d.getUTCDate() - d.getUTCDay();
}

/** Swiss local time (CET/CEST, EU rule: summer time from the last Sunday of March 01:00 UTC to the last Sunday of October 01:00 UTC) -> UTC. */
export function zurichToUtc(year: number, month: number, day: number, hour: number, minute: number): Date {
  const start = Date.UTC(year, 2, lastSunday(year, 2), 1);
  const end = Date.UTC(year, 9, lastSunday(year, 9), 1);
  const guess = Date.UTC(year, month, day, hour - 1, minute); // as if CET
  const summer = guess - 3600000 >= start - 3600000 && guess < end;
  return new Date(Date.UTC(year, month, day, hour - (summer ? 2 : 1), minute));
}

/** Unit vector pointing towards the sun in world coordinates (x east, y up, z south). */
export function sunVector(elevation: number, azimuth: number): [number, number, number] {
  const el = elevation * RAD, az = azimuth * RAD;
  return [Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)];
}
