// Match app identities, never titles or artist metadata. Browser sessions remain eligible.
export function isDedicatedMediaIdentity(value: string): boolean {
  const id = value.trim().toLowerCase()
  const executable = id.split(/[\\/]/).at(-1) ?? id
  return /^(astra|spotify|tidal)(?:\.exe|\.desktop)?$/.test(executable)
    || /^(com\.astra\.musicplayer|com\.spotify\.client|com\.tidal\.desktop)(?:\.helper(?:\..*)?)?$/.test(id)
    || /^(com\.squirrel\.(?:astra\.astra|spotify\.spotify|tidal\.tidal))$/.test(id)
    || /^(spotifyab\.spotifymusic_[a-z0-9]+!spotify|tidalmusicas\.tidal_[a-z0-9]+!tidal)$/.test(id)
    || /^(tidal[- ]hi[- ]?fi|com\.mastermindzh\.tidal-hifi|com\.spotify\.client|com\.astra\.musicplayer)(?:\.desktop)?$/.test(id)
    || /^org\.mpris\.mediaplayer2\.(?:astra|spotify|tidal|tidal-hifi)(?:\..+)?$/.test(id)
}
