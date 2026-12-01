import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleMarker, MapContainer, Popup, TileLayer, Tooltip, useMap } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import { LoaderCircle, RefreshCw, ShoppingBag, Truck, Utensils } from 'lucide-react';
import { api } from '../../api/client';
import { hasGoogleMapsKey, loadGoogleMaps } from '../../lib/googleMaps';
import { useWebSocket } from '../../hooks/useWebSocket';
import MapLocationSearch from '../../components/maps/MapLocationSearch';

const DEFAULT_CENTER = { latitude: -6.7594617, longitude: 39.2517226 };
const satelliteTileUrl = import.meta.env.VITE_SATELLITE_TILE_URL || '';
const satelliteAttribution = import.meta.env.VITE_SATELLITE_TILE_ATTRIBUTION || 'Satellite imagery provider';
const ORDER_TYPES = [
  { id: 'delivery', label: 'Delivery', icon: Truck, color: '#227653' },
  { id: 'dineIn', label: 'Dine-in', icon: Utensils, color: '#ae002a' },
  { id: 'takeout', label: 'Takeout / pickup', icon: ShoppingBag, color: '#d28a00' },
];

function LeafletMapController({ mapRef, focusPoint }) {
  const map = useMap();
  useEffect(() => {
    mapRef.current = map;
    return () => {
      if (mapRef.current === map) mapRef.current = null;
    };
  }, [map, mapRef]);
  useEffect(() => {
    if (focusPoint) map.flyTo([focusPoint.lat, focusPoint.lng], Math.max(map.getZoom(), 15), { duration: 0.4 });
  }, [map, focusPoint]);
  return null;
}

function createInfoContent(title, details) {
  const container = document.createElement('div');
  container.className = 'customer-map-info';
  const heading = document.createElement('strong');
  heading.textContent = title;
  container.appendChild(heading);
  details.forEach((detail) => {
    const line = document.createElement('p');
    line.textContent = detail;
    container.appendChild(line);
  });
  return container;
}

export default function CustomerLocationsMap() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [mapError, setMapError] = useState('');
  const [googleMapReady, setGoogleMapReady] = useState(false);
  const [enabledTypes, setEnabledTypes] = useState({ delivery: true, dineIn: true, takeout: true });
  const [focusPoint, setFocusPoint] = useState(null);
  const googleElement = useRef(null);
  const googleMapRef = useRef(null);
  const leafletMapRef = useRef(null);
  const markersRef = useRef([]);
  const infoWindowRef = useRef(null);

  const refreshLocations = useCallback(async () => {
    setRefreshing(true);
    try {
      const result = await api.getAnalyticsCustomerLocations();
      setData(result);
      setError('');
    } catch (loadError) {
      setError(loadError.message || 'Customer location data could not be loaded.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    refreshLocations();
    const timer = window.setInterval(refreshLocations, 60000);
    return () => window.clearInterval(timer);
  }, [refreshLocations]);

  useWebSocket((event) => {
    if (['order:created', 'order:updated', 'order:deleted', 'payment:confirmed'].includes(event)) refreshLocations();
  });

  useEffect(() => {
    if (!hasGoogleMapsKey()) return undefined;
    let active = true;
    loadGoogleMaps().then(([maps]) => {
      if (!active || !googleElement.current) return;
      const map = new maps.Map(googleElement.current, {
        center: { lat: DEFAULT_CENTER.latitude, lng: DEFAULT_CENTER.longitude },
        zoom: 12,
        mapTypeId: maps.MapTypeId.HYBRID,
        mapTypeControl: true,
        streetViewControl: false,
        fullscreenControl: true,
      });
      googleMapRef.current = map;
      infoWindowRef.current = new maps.InfoWindow();
      setGoogleMapReady(true);
    }).catch((mapLoadError) => {
      if (active) setMapError(mapLoadError.message || 'Google satellite maps could not load.');
    });
    return () => {
      active = false;
      markersRef.current.forEach((marker) => marker.setMap(null));
      markersRef.current = [];
      googleMapRef.current = null;
    };
  }, []);

  const restaurant = data?.restaurant || DEFAULT_CENTER;
  const totals = data?.totals || {};
  const locations = data?.locations || [];
  const showGoogleMap = hasGoogleMapsKey() && !mapError;

  useEffect(() => {
    if (!googleMapReady || !googleMapRef.current) return;
    googleMapRef.current.setCenter({ lat: Number(restaurant.latitude), lng: Number(restaurant.longitude) });
  }, [googleMapReady, restaurant.latitude, restaurant.longitude]);

  useEffect(() => {
    if (!googleMapReady || !googleMapRef.current || !window.google?.maps) return;
    markersRef.current.forEach((marker) => marker.setMap(null));
    markersRef.current = [];
    const map = googleMapRef.current;
    const addMarker = (position, title, label, content) => {
      const marker = new window.google.maps.Marker({ map, position, title, label });
      marker.addListener('click', () => {
        infoWindowRef.current.setContent(content);
        infoWindowRef.current.open({ map, anchor: marker });
      });
      markersRef.current.push(marker);
    };

    const branchTypes = ORDER_TYPES.filter((type) => type.id !== 'delivery' && enabledTypes[type.id]);
    const branchOrders = branchTypes.reduce((sum, type) => sum + Number(totals[`${type.id}Orders`] || 0), 0);
    if (branchOrders > 0) {
      const details = branchTypes
        .filter((type) => Number(totals[`${type.id === 'dineIn' ? 'dineIn' : type.id}Orders`] || 0) > 0)
        .map((type) => `${type.label}: ${totals[`${type.id === 'dineIn' ? 'dineIn' : type.id}Orders`]} orders · ${totals[`${type.id === 'dineIn' ? 'dineIn' : type.id}Customers`]} customers`);
      addMarker(
        { lat: Number(restaurant.latitude), lng: Number(restaurant.longitude) },
        restaurant.label || 'Wrap & Roll restaurant',
        'R',
        createInfoContent(restaurant.label || 'Wrap & Roll restaurant', details),
      );
    }

    if (enabledTypes.delivery) {
      locations.forEach((location) => {
        addMarker(
          { lat: Number(location.latitude), lng: Number(location.longitude) },
          `${location.orders} delivery orders · ${location.customers} customers`,
          String(location.orders),
          createInfoContent('Delivery area', [`${location.orders} orders · ${location.customers} customers`]),
        );
      });
    }
    return () => markersRef.current.forEach((marker) => marker.setMap(null));
  }, [enabledTypes, googleMapReady, locations, restaurant, totals]);

  const selectLocation = ({ latitude, longitude }) => {
    const point = { lat: Number(latitude), lng: Number(longitude) };
    setFocusPoint(point);
    if (googleMapRef.current) {
      googleMapRef.current.panTo(point);
      googleMapRef.current.setZoom(16);
    } else {
      leafletMapRef.current?.flyTo([point.lat, point.lng], 16, { duration: 0.4 });
    }
  };

  const branchOrders = (type) => Number(totals[`${type}Orders`] || 0);
  const branchCustomers = (type) => Number(totals[`${type}Customers`] || 0);
  const branchHasVisibleOrders = (enabledTypes.dineIn && branchOrders('dineIn'))
    || (enabledTypes.takeout && branchOrders('takeout'));
  const branchOrderCount = (enabledTypes.dineIn ? branchOrders('dineIn') : 0)
    + (enabledTypes.takeout ? branchOrders('takeout') : 0);

  return (
    <section className="space-y-4" aria-label="Customer locations map">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-[#ae002a]">Customer geography</p>
          <h2 className="mt-1 font-display text-xl font-bold text-[#1f1d1b]">Where customers order from</h2>
          <p className="mt-1 text-xs text-[#746e67]">Delivery clusters are grouped by nearby coordinates. Dine-in and takeout orders point to the restaurant; customer identities are not shown.</p>
        </div>
        <button type="button" onClick={refreshLocations} disabled={refreshing} className="inline-flex items-center gap-2 rounded-xl border border-[#ebdccb] bg-white px-3 py-2 text-xs font-bold text-[#ae002a] disabled:opacity-50">
          <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} /> Refresh map
        </button>
      </div>

      {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {[
          ['Customers', totals.customers || 0],
          ['Delivery orders', totals.deliveryOrders || 0],
          ['Dine-in orders', totals.dineInOrders || 0],
          ['Takeout orders', totals.takeoutOrders || 0],
          ['Delivery locations missing', totals.unmappedDeliveryOrders || 0],
        ].map(([label, value]) => (
          <div key={label} className="rounded-2xl border border-[#ebdccb] bg-white p-3 shadow-sm">
            <p className="text-[10px] font-bold uppercase tracking-wide text-[#746e67]">{label}</p>
            <p className="mt-1 font-display text-xl font-bold text-[#1f1d1b]">{loading ? '…' : value}</p>
          </div>
        ))}
      </div>

      <div className="overflow-hidden rounded-3xl border border-[#ebdccb] bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#ebdccb] p-3">
          <div className="flex flex-wrap gap-2">
            {ORDER_TYPES.map(({ id, label, icon: Icon, color }) => (
              <button
                key={id}
                type="button"
                aria-pressed={enabledTypes[id]}
                onClick={() => setEnabledTypes((current) => ({ ...current, [id]: !current[id] }))}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-bold ${enabledTypes[id] ? 'bg-[#fbf6ee] text-[#1f1d1b]' : 'bg-white text-[#746e67]'}`}
                style={{ borderColor: enabledTypes[id] ? color : '#ebdccb' }}
              >
                <Icon size={14} style={{ color }} /> {label}
              </button>
            ))}
          </div>
          <span className="text-[11px] text-[#746e67]">{googleMapReady ? 'Google satellite hybrid' : satelliteTileUrl ? 'Satellite tiles' : 'OpenStreetMap'}</span>
        </div>

        <div className="relative h-[min(68vh,640px)] min-h-[420px]">
          {showGoogleMap ? (
            <div ref={googleElement} className="h-full w-full" aria-label="Satellite customer order map" />
          ) : (
            <MapContainer
              key={`${restaurant.latitude}-${restaurant.longitude}`}
              center={[Number(restaurant.latitude), Number(restaurant.longitude)]}
              zoom={12}
              scrollWheelZoom
              className="h-full w-full"
            >
              <TileLayer
                attribution={satelliteTileUrl ? satelliteAttribution : '&copy; OpenStreetMap contributors'}
                url={satelliteTileUrl || 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'}
              />
              <LeafletMapController mapRef={leafletMapRef} focusPoint={focusPoint} />
              {branchHasVisibleOrders && (
                <CircleMarker center={[Number(restaurant.latitude), Number(restaurant.longitude)]} radius={13} pathOptions={{ color: '#ae002a', weight: 3, fillColor: '#fff', fillOpacity: 1 }}>
                  <Tooltip direction="top" offset={[0, -10]}>{restaurant.label || 'Wrap & Roll'} · {branchOrderCount} orders</Tooltip>
                  <Popup>
                    <strong>{restaurant.label || 'Wrap & Roll restaurant'}</strong>
                    {enabledTypes.dineIn && branchOrders('dineIn') > 0 && <p>{branchOrders('dineIn')} dine-in orders · {branchCustomers('dineIn')} customers</p>}
                    {enabledTypes.takeout && branchOrders('takeout') > 0 && <p>{branchOrders('takeout')} takeout orders · {branchCustomers('takeout')} customers</p>}
                  </Popup>
                </CircleMarker>
              )}
              {enabledTypes.delivery && locations.map((location) => (
                <CircleMarker key={`${location.latitude},${location.longitude}`} center={[Number(location.latitude), Number(location.longitude)]} radius={Math.min(16, 7 + Math.log2(Number(location.orders) || 1))} pathOptions={{ color: '#227653', weight: 2, fillColor: '#227653', fillOpacity: 0.72 }}>
                  <Tooltip>{location.orders} delivery orders</Tooltip>
                  <Popup><strong>Delivery area</strong><br />{location.orders} orders · {location.customers} customers</Popup>
                </CircleMarker>
              ))}
            </MapContainer>
          )}

          <MapLocationSearch center={{ latitude: Number(restaurant.latitude), longitude: Number(restaurant.longitude) }} onSelect={selectLocation} className="absolute left-3 right-3 top-3 z-[1000] max-w-lg" />

          {showGoogleMap && !googleMapReady && <div className="absolute inset-0 z-[500] flex items-center justify-center bg-white/60 text-sm text-[#746e67]"><LoaderCircle size={16} className="mr-2 animate-spin text-[#ae002a]" /> Loading satellite map…</div>}
          {!googleMapReady && (mapError || !hasGoogleMapsKey()) && (
            <p className="absolute bottom-3 left-3 z-[500] rounded-lg bg-white/95 px-3 py-2 text-[11px] text-[#746e67] shadow">
              {satelliteTileUrl ? 'Satellite tiles are active.' : 'Satellite imagery needs a configured Google Maps key or satellite tile URL; showing OpenStreetMap.'}
            </p>
          )}
          {loading && <div className="absolute bottom-3 right-3 z-[500] rounded-lg bg-white/95 px-3 py-2 text-xs text-[#746e67] shadow">Loading customer locations…</div>}
        </div>
      </div>
    </section>
  );
}
