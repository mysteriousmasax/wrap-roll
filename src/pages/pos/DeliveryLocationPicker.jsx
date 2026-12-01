import { useEffect, useRef, useState } from 'react';
import { LocateFixed, LoaderCircle } from 'lucide-react';
import { formatGooglePlace, hasGoogleMapsKey, loadGoogleMaps, reverseGoogleGeocode } from '../../lib/googleMaps';
import MapLocationSearch from '../../components/maps/MapLocationSearch';

const DEFAULT_CENTER = { lat: -6.7594617, lng: 39.2517226 };

export default function DeliveryLocationPicker({ value, latitude, longitude, onChange }) {
  const mapElement = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [query, setQuery] = useState(value || '');
  const [locating, setLocating] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [mapError, setMapError] = useState('');
  const [selectionError, setSelectionError] = useState('');
  const selectedPoint = latitude != null && longitude != null ? { lat: Number(latitude), lng: Number(longitude) } : null;

  useEffect(() => {
    if (value !== query) setQuery(value || '');
  }, [value, query]);

  const updateMarker = (point) => {
    if (!window.google?.maps || !mapRef.current) return;
    if (!markerRef.current) {
      markerRef.current = new window.google.maps.Marker({ map: mapRef.current, position: point, title: 'Drop-off location' });
    } else {
      markerRef.current.setPosition(point);
      markerRef.current.setMap(mapRef.current);
    }
  };

  const commitLocation = (address, nextLatitude, nextLongitude) => {
    const point = { lat: nextLatitude, lng: nextLongitude };
    setQuery(address);
    setSelectionError('');
    updateMarker(point);
    mapRef.current?.panTo(point);
    mapRef.current?.setZoom(16);
    onChangeRef.current({ address, latitude: nextLatitude, longitude: nextLongitude });
  };

  const selectCoordinates = async (nextLatitude, nextLongitude, place = null) => {
    try {
      const resolved = place
        ? formatGooglePlace(place)
        : await reverseGoogleGeocode(nextLatitude, nextLongitude);
      commitLocation(resolved.address || `${nextLatitude.toFixed(6)}, ${nextLongitude.toFixed(6)}`, nextLatitude, nextLongitude);
    } catch (error) {
      setSelectionError(error.message || 'Google Maps could not identify this location.');
    }
  };

  useEffect(() => {
    if (!hasGoogleMapsKey()) {
      setMapError('Google Maps API key is not configured.');
      return undefined;
    }
    let active = true;
    loadGoogleMaps().then(([{ Map }]) => {
      if (!active || !mapElement.current) return;
      const map = new Map(mapElement.current, {
        center: selectedPoint || DEFAULT_CENTER,
        zoom: selectedPoint ? 16 : 13,
        mapTypeId: window.google.maps.MapTypeId.HYBRID,
        mapTypeControl: true,
        streetViewControl: false,
        fullscreenControl: false,
      });
      mapRef.current = map;
      map.addListener('click', ({ latLng }) => selectCoordinates(latLng.lat(), latLng.lng()));
      if (selectedPoint) updateMarker(selectedPoint);
      setMapReady(true);
    }).catch((error) => {
      if (active) setMapError(error.message || 'Google Maps could not load.');
    });
    return () => {
      active = false;
      markerRef.current?.setMap(null);
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!mapRef.current || !selectedPoint) return;
    mapRef.current.panTo(selectedPoint);
    mapRef.current.setZoom(16);
    updateMarker(selectedPoint);
  }, [latitude, longitude]);

  const selectPlace = ({ latitude: selectedLatitude, longitude: selectedLongitude, address, label }) => {
    commitLocation(address || label || `${selectedLatitude}, ${selectedLongitude}`, selectedLatitude, selectedLongitude);
  };

  const useCurrentLocation = () => {
    if (!navigator.geolocation) {
      setSelectionError('Location is not supported by this browser.');
      return;
    }
    setLocating(true);
    setSelectionError('');
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => selectCoordinates(coords.latitude, coords.longitude).finally(() => setLocating(false)),
      (error) => {
        setSelectionError(error.message || 'Could not read your current location.');
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  return (
    <div className="space-y-2.5">
      {selectionError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{selectionError}</p>}
      <div className="relative overflow-hidden rounded-xl border border-outline-variant">
        <div ref={mapElement} className="h-52 w-full" aria-label="Google satellite delivery location map" />
        {mapReady && <MapLocationSearch
          center={{ latitude: selectedPoint?.lat ?? DEFAULT_CENTER.lat, longitude: selectedPoint?.lng ?? DEFAULT_CENTER.lng }}
          value={query}
          onQueryChange={(nextQuery) => {
            setQuery(nextQuery);
            onChange({ address: nextQuery, latitude: null, longitude: null });
          }}
          onSelect={selectPlace}
          className="absolute left-2 right-2 top-2 z-10"
          placeholder="Search shops, malls, roads or any place"
        />}
        {!mapReady && !mapError && <div className="absolute inset-0 flex items-center justify-center bg-white/70 text-xs text-surface-on-variant"><LoaderCircle size={16} className="mr-2 animate-spin" /> Loading Google satellite map…</div>}
        {mapError && <p role="alert" className="absolute inset-x-2 bottom-2 z-10 rounded-lg bg-white/95 px-3 py-2 text-xs text-red-700 shadow">Google Maps could not load: {mapError}</p>}
        <button type="button" onClick={useCurrentLocation} disabled={locating || !mapReady} className="absolute bottom-2 right-2 z-20 inline-flex items-center gap-1.5 rounded-lg border border-outline-variant bg-white px-2.5 py-2 text-xs font-bold text-primary shadow-md hover:bg-surface-container-low disabled:opacity-60"><LocateFixed size={14} /> {locating ? 'Locating...' : 'Use my location'}</button>
      </div>
      <p className="text-[11px] leading-snug text-surface-on-variant">{mapReady ? 'Search for a place or tap the Google map to pin the exact drop-off point.' : 'Google Maps is required to search and select a delivery location.'}</p>
    </div>
  );
}
