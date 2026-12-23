// Night Tower airport list.
// To add an airport, copy one block and change the values.
// To remove one, delete its block. The first airport is the one the app opens on.
// atc: the page on LiveATC.net that lists that airport's live radio feeds.
window.NT_AIRPORTS = [
  {
    icao: "KBDL",
    name: "Bradley International",
    city: "Windsor Locks, CT",
    lat: 41.9389,
    lon: -72.6832,
    atc: "https://www.liveatc.net/search/?icao=KBDL"
  },
  {
    icao: "KJFK",
    name: "John F. Kennedy International",
    city: "New York, NY",
    lat: 40.6413,
    lon: -73.7781,
    atc: "https://www.liveatc.net/search/?icao=KJFK"
  },
  {
    icao: "EGLL",
    name: "London Heathrow",
    city: "London, UK",
    lat: 51.4700,
    lon: -0.4543,
    atc: "https://www.liveatc.net/search/?icao=EGLL",
    atcNote: "UK law bars public streaming of air traffic radio, so Heathrow usually has no live feed."
  },
  {
    icao: "LFPG",
    name: "Paris Charles de Gaulle",
    city: "Paris, France",
    lat: 49.0097,
    lon: 2.5479,
    atc: "https://www.liveatc.net/search/?icao=LFPG"
  }
];
