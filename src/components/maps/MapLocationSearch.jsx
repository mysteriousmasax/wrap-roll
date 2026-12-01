import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, MapPin, Search } from 'lucide-react';
import { hasGoogleMapsKey, loadGoogleMaps } from '../../lib/googleMaps';

async function searchOpenStreetMap(query, center) {
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.search = new URLSearchParams({
    format: 'jsonv2',
    addressdetails: '1',
    limit: '6',
    'accept-language': 'en',
    viewbox: `${center.longitude - 0.5},${center.latitude + 0.4},${center.longitude + 0.5},${center.latitude - 0.4}`,
    bounded: '0',
    q: query,
  }).toString();
  const response = await fetch(url);
  if (!response.ok) throw new Error('Location search is temporarily unavailable.');
  const results = await response.json();
  return results.map((result) => ({
    id: String(result.place_id),
    label: result.name || result.display_name,
    detail: result.name ? result.display_name : '',
    latitude: Number(result.lat),
    longitude: Number(result.lon),
  })).filter((result) => Number.isFinite(result.latitude) && Number.isFinite(result.longitude));
}

export default function MapLocationSearch({
  center,
  onSelect,
  placeholder = 'Search shops, malls, roads or any place',
  className = '',
}) {
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const requestRef = useRef(0);

  useEffect(() => {
    const trimmedQuery = query.trim();
    const requestId = ++requestRef.current;
    setError('');
    if (trimmedQuery.length < 2) {
      setSuggestions([]);
      setSearching(false);
      return undefined;
    }

    const timer = window.setTimeout(async () => {
      setSearching(true);
      let googleError = null;
      if (hasGoogleMapsKey()) {
        try {
          await loadGoogleMaps();
          if (requestId !== requestRef.current) return;
          const service = new window.google.maps.places.AutocompleteService();
          const results = await new Promise((resolve, reject) => {
            service.getPlacePredictions({
              input: trimmedQuery,
              componentRestrictions: { country: 'tz' },
              locationBias: {
                center: { lat: center.latitude, lng: center.longitude },
                radius: 50000,
              },
            }, (places, status) => {
              const placesLibrary = window.google.maps.places;
              if (status === placesLibrary.PlacesServiceStatus.OK) resolve(places || []);
              else if (status === placesLibrary.PlacesServiceStatus.ZERO_RESULTS) resolve([]);
              else reject(new Error('Google place search is unavailable.'));
            });
          });
          if (requestId !== requestRef.current) return;
          if (results.length) {
            setSuggestions(results.map((result) => ({
              id: result.place_id,
              label: result.structured_formatting?.main_text || result.description,
              detail: result.structured_formatting?.secondary_text || '',
              placeId: result.place_id,
            })));
            setSearching(false);
            return;
          }
        } catch (searchError) {
          googleError = searchError;
        }
      }

      try {
        const results = await searchOpenStreetMap(trimmedQuery, center);
        if (requestId === requestRef.current) setSuggestions(results);
      } catch (searchError) {
        if (requestId === requestRef.current) {
          setSuggestions([]);
          setError(searchError.message || googleError?.message || 'Location search is temporarily unavailable.');
        }
      } finally {
        if (requestId === requestRef.current) setSearching(false);
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [center.latitude, center.longitude, query]);

  const chooseSuggestion = async (suggestion) => {
    setError('');
    if (!suggestion.placeId) {
      setQuery(suggestion.label);
      setSuggestions([]);
      onSelect(suggestion);
      return;
    }
    setSearching(true);
    try {
      const [, { PlacesService }] = await loadGoogleMaps();
      const service = new PlacesService(document.createElement('div'));
      const place = await new Promise((resolve, reject) => {
        service.getDetails({ placeId: suggestion.placeId, fields: ['name', 'formatted_address', 'geometry'] }, (result, status) => {
          if (status !== window.google.maps.places.PlacesServiceStatus.OK || !result?.geometry?.location) {
            reject(new Error('The selected location could not be opened. Try another result.'));
            return;
          }
          resolve(result);
        });
      });
      const location = place.geometry.location;
      const selection = {
        latitude: location.lat(),
        longitude: location.lng(),
        label: place.name || place.formatted_address || suggestion.label,
        address: place.formatted_address || suggestion.label,
      };
      setQuery(selection.label);
      setSuggestions([]);
      onSelect(selection);
    } catch (selectionError) {
      setError(selectionError.message || 'The selected location could not be opened.');
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className={`relative ${className}`}>
      <Search size={16} className="pointer-events-none absolute left-3 top-1/2 z-10 -translate-y-1/2 text-[#746e67]" />
      <input
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setSuggestions([]);
          setSearching(event.target.value.trim().length >= 2);
        }}
        placeholder={placeholder}
        autoComplete="off"
        aria-label="Search map locations"
        className="w-full rounded-xl border border-[#ebdccb] bg-white/95 py-3 pl-9 pr-10 text-sm shadow-lg outline-none focus:border-[#ae002a]"
      />
      {searching && <LoaderCircle size={16} className="absolute right-3 top-1/2 animate-spin text-[#ae002a]" />}
      {suggestions.length > 0 && (
        <div className="absolute left-0 right-0 top-full z-[1001] mt-1 max-h-72 overflow-y-auto rounded-xl border border-[#ebdccb] bg-white shadow-xl">
          {suggestions.map((suggestion) => (
            <button key={suggestion.id} type="button" onClick={() => chooseSuggestion(suggestion)} className="flex w-full items-start gap-2 border-b border-[#ebdccb]/70 px-3 py-2.5 text-left last:border-0 hover:bg-[#fbf6ee]">
              <MapPin size={14} className="mt-0.5 shrink-0 text-[#ae002a]" />
              <span className="min-w-0"><strong className="block truncate text-xs text-[#1f1d1b]">{suggestion.label}</strong>{suggestion.detail && <span className="block truncate text-[11px] text-[#746e67]">{suggestion.detail}</span>}</span>
            </button>
          ))}
        </div>
      )}
      {error && <p role="alert" className="mt-1 rounded-lg bg-white px-3 py-2 text-xs text-red-700 shadow">{error}</p>}
      {!searching && !error && query.trim().length >= 2 && suggestions.length === 0 && (
        <p className="mt-1 rounded-lg bg-white px-3 py-2 text-xs text-[#746e67] shadow">No matching places found. Try a shop, landmark, street or area.</p>
      )}
    </div>
  );
}
