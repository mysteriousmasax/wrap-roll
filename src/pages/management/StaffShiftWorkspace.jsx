import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, CircleDollarSign, ClipboardCheck, Clock3, LogIn, LogOut, PackageCheck, Plus, Save, ShieldAlert, Trash2 } from 'lucide-react';
import PageHeader from '../../components/layout/PageHeader';
import Button from '../../components/ui/Button';
import Card from '../../components/ui/Card';
import Input from '../../components/ui/Input';
import Modal from '../../components/ui/Modal';
import { api } from '../../api/client';
import useAuthStore from '../../store/useAuthStore';
import useSettingsStore from '../../store/useSettingsStore';
import { useWebSocket } from '../../hooks/useWebSocket';
import { getBusinessDate } from '../../utils/businessDate';

const rolePhases = {
  admin: ['morning-kitchen', 'foh-digital', 'lunch-rush', 'midday-handover', 'evening-close'],
  executive: ['morning-kitchen', 'foh-digital', 'lunch-rush', 'midday-handover', 'evening-close'],
  manager: ['morning-kitchen', 'foh-digital', 'lunch-rush', 'midday-handover', 'evening-close'],
  foh: ['foh-digital', 'lunch-rush', 'midday-handover', 'evening-close'],
  kitchen: ['morning-kitchen', 'lunch-rush', 'midday-handover', 'evening-close'],
};

const phasesByShift = {
  morning: ['morning-kitchen', 'foh-digital', 'lunch-rush', 'midday-handover'],
  evening: ['lunch-rush', 'midday-handover', 'evening-close'],
  full_day: ['morning-kitchen', 'foh-digital', 'lunch-rush', 'midday-handover', 'evening-close'],
};

const inventoryName = (item) => String(item?.name || '').trim().toLowerCase();
const shiftStorageLocations = [
  { column: 'back_freezer_chiller', label: 'Back / freezer / chiller' },
  { column: 'refrigerator', label: 'Refrigerator' },
  { column: 'front_sandwich', label: 'Front sandwich' },
  { column: 'front_pizza', label: 'Front pizza' },
  { column: 'front_burger', label: 'Front burger' },
  { column: 'unassigned', label: 'Unassigned' },
];
const emptyStorageCounts = () => Object.fromEntries(shiftStorageLocations.map(({ column }) => [column, '']));
const normalizeShift = (value, fallback = 'morning') => {
  const normalized = String(value || '').trim().toLowerCase();
  return /(?:full|all|whole)[ -]*day/.test(normalized) || normalized === 'full_day'
    ? 'full_day'
    : normalized.includes('evening') ? 'evening' : normalized.includes('morning') ? 'morning' : fallback;
};
const sameCount = (value, previousValue) => value !== '' && value != null
  && previousValue !== '' && previousValue != null
  && Number(value) === Number(previousValue);

function getInventoryCountMetrics(row) {
  const liveQuantity = row.liveQuantity == null && row.expectedQuantity == null
    ? null
    : Number(row.liveQuantity ?? row.expectedQuantity);
  const prepDelta = Number(row.added || 0) - Number(row.appliedAdded || 0);
  const openingExpected = sameCount(row.opening, row.currentStaffCount?.opening)
    ? row.openingExpectedQuantity ?? row.expectedQuantity ?? liveQuantity
    : liveQuantity;
  const closingExpected = sameCount(row.closing, row.currentStaffCount?.closing)
    && sameCount(row.added, row.currentStaffCount?.added)
    ? row.closingExpectedQuantity ?? row.expectedQuantity ?? (liveQuantity == null ? null : liveQuantity + prepDelta)
    : liveQuantity == null ? null : liveQuantity + prepDelta;
  return {
    liveQuantity,
    prepDelta,
    openingExpected,
    closingExpected,
    hasOpeningVariance: row.opening !== '' && openingExpected != null && Math.abs(Number(row.opening) - Number(openingExpected)) >= 1e-9,
    hasClosingVariance: row.closing !== '' && closingExpected != null && Math.abs(Number(row.closing) - Number(closingExpected)) >= 1e-9,
  };
}

function withInventoryLinks(handover, items, date, shift) {
  return {
    ...handover,
    inventoryCounts: (handover.inventoryCounts || []).map((row, index) => {
      const match = items.find((item) => Number(item.id) === Number(row.inventoryId))
        || items.find((item) => inventoryName(item) === String(row.item || '').trim().toLowerCase());
      const ownCount = row.currentStaffCount;
      return {
        ...row,
        inventoryId: row.inventoryId || match?.id || '',
        unit: match?.unit || row.unit || 'units',
        expectedQuantity: row.expectedQuantity ?? match?.quantity ?? null,
        liveQuantity: match ? Number(match.quantity || 0) : row.liveQuantity == null ? null : Number(row.liveQuantity),
        appliedAdded: Number(ownCount?.appliedAdded || 0),
        openingExpectedQuantity: ownCount?.openingExpectedQuantity ?? ownCount?.expectedQuantity ?? null,
        closingExpectedQuantity: ownCount?.closingExpectedQuantity ?? ownCount?.expectedQuantity ?? null,
        opening: ownCount ? String(ownCount.opening ?? '') : '',
        openingReason: ownCount?.openingReason || '',
        added: ownCount ? String(ownCount.added ?? '') : '',
        closing: ownCount ? String(ownCount.closing ?? '') : '',
        closingReason: ownCount?.closingReason || '',
        storageCounts: ownCount?.storageCounts
          ? Object.fromEntries(shiftStorageLocations.map(({ column }) => [column, String(ownCount.storageCounts[column] ?? '')]))
          : emptyStorageCounts(),
        status: ownCount?.status || row.status || 'ok',
        clientKey: `${date}-${shift}-${index}`,
      };
    }),
  };
}

function refreshInventoryLinks(handover, items) {
  return {
    ...handover,
    inventoryCounts: (handover.inventoryCounts || []).map((row) => {
      const match = items.find((item) => Number(item.id) === Number(row.inventoryId))
        || items.find((item) => inventoryName(item) === String(row.item || '').trim().toLowerCase());
      if (!match) return row;
      return {
        ...row,
        inventoryId: row.inventoryId || match.id,
        unit: match.unit || row.unit || 'units',
        expectedQuantity: match.quantity,
        liveQuantity: Number(match.quantity || 0),
      };
    }),
  };
}

function displayMinutes(value) {
  const minutes = Number(value || 0);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export default function StaffShiftWorkspace() {
  const currentUser = useAuthStore((state) => state.currentUser);
  const timezone = useSettingsStore((state) => state.settings.timezone);
  const role = currentUser?.role || 'foh';
  const [date, setDate] = useState(() => getBusinessDate(new Date(), timezone));
  const [shift, setShift] = useState('morning');
  const [workspace, setWorkspace] = useState(null);
  const [inventoryItems, setInventoryItems] = useState([]);
  const [selectedInventoryId, setSelectedInventoryId] = useState('');
  const [inventoryItemSearch, setInventoryItemSearch] = useState('');
  const [showStockItemModal, setShowStockItemModal] = useState(false);
  const [newStockItem, setNewStockItem] = useState({ name: '', unit: 'units' });
  const [stockItemError, setStockItemError] = useState('');
  const [creatingStockItem, setCreatingStockItem] = useState(false);
  const [inventoryReady, setInventoryReady] = useState(false);
  const [handover, setHandover] = useState(null);
  const [checklist, setChecklist] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const inventoryItemsRef = useRef(inventoryItems);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getMyShiftWorkspace(), api.getInventory()])
      .then(([nextWorkspace, items]) => {
        if (cancelled) return;
        setWorkspace(nextWorkspace);
        setDate(nextWorkspace.date || getBusinessDate(new Date(), timezone));
        setShift(normalizeShift(nextWorkspace.active?.notes, normalizeShift(nextWorkspace.shift?.label)));
        setInventoryItems(items || []);
        setInventoryReady(true);
      })
      .catch((requestError) => { if (!cancelled) setError(requestError.message || 'Unable to load your shift workspace.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    inventoryItemsRef.current = inventoryItems;
  }, [inventoryItems]);

  useEffect(() => {
    if (!date || !inventoryReady) return undefined;
    let cancelled = false;
    api.getShiftHandover(date, shift)
      .then((result) => { if (!cancelled) setHandover(withInventoryLinks(result, inventoryItemsRef.current, date, shift)); })
      .catch((requestError) => { if (!cancelled) setError(requestError.message || 'Unable to load payment and stock counts.'); });
    return () => { cancelled = true; };
  }, [date, shift, inventoryReady]);

  useEffect(() => {
    if (!date) return undefined;
    let cancelled = false;
    api.getOperationalChecklists(date)
      .then((result) => { if (!cancelled) setChecklist(result); })
      .catch((requestError) => { if (!cancelled) setError(requestError.message || 'Unable to load your daily checklist.'); });
    return () => { cancelled = true; };
  }, [date]);

  useWebSocket((event, data) => {
    if (event === 'staff:updated') {
      api.getMyShiftWorkspace().then(setWorkspace).catch(() => {});
    }
    if (event === 'business:updated' && data?.type === 'shift_handover_saved' && data.date === date && data.shift === shift) {
      api.getShiftHandover(date, shift)
        .then((result) => setHandover(withInventoryLinks(result, inventoryItems, date, shift)))
        .catch((requestError) => setError(requestError.message || 'Unable to refresh the shift count.'));
    }
    if (['order:created', 'order:updated', 'payment:confirmed'].includes(event)) {
      api.getShiftHandover(date, shift)
        .then((result) => setHandover(withInventoryLinks(result, inventoryItems, date, shift)))
        .catch((requestError) => setError(requestError.message || 'Unable to refresh the shift count.'));
    }
    if (event === 'inventory:updated') {
      api.getInventory()
        .then((items) => {
          const nextItems = items || [];
          setInventoryItems(nextItems);
          setHandover((current) => current ? refreshInventoryLinks(current, nextItems) : current);
        })
        .catch((requestError) => setError(requestError.message || 'Unable to refresh inventory after a stock update.'));
    }
  });

  const refreshWorkspace = async () => {
    const result = await api.getMyShiftWorkspace();
    setWorkspace(result);
    return result;
  };

  const clock = async () => {
    setWorking(true);
    setError('');
    setMessage('');
    let location = null;
    if (!workspace?.active && navigator.geolocation) {
      location = await new Promise((resolve) => navigator.geolocation.getCurrentPosition(
        ({ coords }) => resolve({ latitude: coords.latitude, longitude: coords.longitude }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 6000, maximumAge: 300000 }
      ));
    }
    try {
      const result = await api.clockMyShift(workspace?.active ? 'out' : 'in', location);
      setWorkspace(result);
      const event = result.clockEvent;
      if (result.shift?.label) setShift(result.shift.label);
      setMessage(event?.action === 'clock_in'
        ? event.lateMinutes ? `Clocked in ${event.lateMinutes} minutes late.` : 'Clocked in. Your shift has started.'
        : event?.overtimeMinutes ? `Clocked out. ${event.overtimeMinutes} minutes of overtime recorded.` : 'Clocked out. Shift complete.');
    } catch (requestError) {
      setError(requestError.message || 'Unable to update your clock.');
    } finally {
      setWorking(false);
    }
  };

  const updateTask = async (task, status) => {
    try {
      await api.updateMyStaffTask(task.id, status);
      await refreshWorkspace();
    } catch (requestError) {
      setError(requestError.message || 'Unable to update this task.');
    }
  };

  const toggleChecklistTask = async (phase, task) => {
    setChecklist((current) => ({
      ...current,
      phases: current.phases.map((group) => group.id !== phase.id ? group : ({
        ...group,
        tasks: group.tasks.map((item) => item.key === task.key ? { ...item, completed: !task.completed } : item),
      })),
    }));
    try {
      await api.updateOperationalChecklistTask(date, phase.id, task.key, !task.completed);
    } catch (requestError) {
      setError(requestError.message || 'Unable to save checklist progress.');
      api.getOperationalChecklists(date).then(setChecklist).catch(() => {});
    }
  };

  const updateReconciliation = (key, field, value) => setHandover((current) => ({
    ...current,
    reconciliation: {
      ...current.reconciliation,
      [key]: { ...current.reconciliation[key], [field]: value, ...(field === 'expected' ? { expectedSource: 'manual' } : {}) },
    },
  }));

  const updateInventoryCount = (index, field, value) => setHandover((current) => ({
    ...current,
    inventoryCounts: current.inventoryCounts.map((row, rowIndex) => rowIndex === index ? { ...row, [field]: value } : row),
  }));

  const removeInventoryCount = (index) => setHandover((current) => current ? ({
    ...current,
    inventoryCounts: current.inventoryCounts.filter((_, rowIndex) => rowIndex !== index),
  }) : current);

  const updateInventoryStorageCount = (index, column, value) => setHandover((current) => ({
    ...current,
    inventoryCounts: current.inventoryCounts.map((row, rowIndex) => {
      if (rowIndex !== index) return row;
      const storageCounts = { ...emptyStorageCounts(), ...(row.storageCounts || {}), [column]: value };
      const hasAllLocations = shiftStorageLocations.every(({ column: location }) => storageCounts[location] !== '');
      return {
        ...row,
        storageCounts,
        ...(hasAllLocations
          ? { closing: String(shiftStorageLocations.reduce((sum, { column: location }) => sum + Number(storageCounts[location]), 0)) }
          : {}),
      };
    }),
  }));

  const addInventoryItemToCount = (item) => {
    if (!item) return;
    setHandover((current) => {
      if (!current) return current;
      if (current.inventoryCounts.some((row) => Number(row.inventoryId) === Number(item.id))) return current;
      return {
        ...current,
        inventoryCounts: [...current.inventoryCounts, {
          inventoryId: item.id,
          item: item.name,
          unit: item.unit || 'units',
          opening: '',
          added: '',
          closing: '',
          storageCounts: emptyStorageCounts(),
          status: 'ok',
          staffCounts: [],
          clientKey: `${date}-${shift}-${item.id}`,
        }],
      };
    });
    setSelectedInventoryId('');
  };

  const addInventoryCount = () => {
    const item = inventoryItems.find((entry) => String(entry.id) === selectedInventoryId);
    addInventoryItemToCount(item);
  };

  const saveNewStockItem = async (event) => {
    event.preventDefault();
    const name = newStockItem.name.trim();
    const unit = newStockItem.unit.trim() || 'units';
    if (!name) return setStockItemError('Enter a stock item name.');
    if (!handover) return setStockItemError('Your shift count is still loading. Try again in a moment.');

    const existingItem = inventoryItems.find((item) => (
      inventoryName(item) === name.toLowerCase() && String(item.unit || 'units').trim().toLowerCase() === unit.toLowerCase()
    ));
    if (existingItem) {
      const alreadyCounted = handover?.inventoryCounts?.some((row) => Number(row.inventoryId) === Number(existingItem.id));
      setInventoryItemSearch(existingItem.name);
      if (!alreadyCounted) addInventoryItemToCount(existingItem);
      setMessage(alreadyCounted
        ? `${existingItem.name} is already in this shift's stock count.`
        : `${existingItem.name} already exists and was added to this shift's count. Enter its count, then save the shift close.`);
      setShowStockItemModal(false);
      setNewStockItem({ name: '', unit: 'units' });
      return;
    }

    setCreatingStockItem(true);
    setStockItemError('');
    setError('');
    try {
      const item = await api.createInventory({ name, quantity: 0, unit });
      setInventoryItems((current) => [...current, item]);
      setInventoryItemSearch(item.name);
      addInventoryItemToCount(item);
      setMessage(`${item.name} was created at zero live stock and added to this shift's count. Enter its quantity, then save the shift close. Only Added prep changes live stock.`);
      setShowStockItemModal(false);
      setNewStockItem({ name: '', unit: 'units' });
    } catch (requestError) {
      setStockItemError(requestError.message || 'Unable to add this stock item.');
    } finally {
      setCreatingStockItem(false);
    }
  };

  const saveHandover = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const inventoryCounts = (handover.inventoryCounts || []).map(({ clientKey, ...row }) => row);
      const saved = await api.saveShiftHandover({ ...handover, date, shift, inventoryCounts });
      const refreshedInventory = await api.getInventory();
      setInventoryItems(refreshedInventory || []);
      setHandover(withInventoryLinks(saved, refreshedInventory || [], date, shift));
      const variances = saved.inventoryCounts.filter((row) => row.confirmationStatus === 'variance').length;
      setMessage([
        `Payment reconciliation and stock count saved. Prep entries updated inventory for ${saved.updatedInventoryItems || 0} item(s); opening and closing counts are recorded for review only.`,
        variances ? `${variances} item(s) differ from live system stock; the saved count includes the required reason for review.` : '',
      ].filter(Boolean).join(' '));
    } catch (requestError) {
      setError(requestError.message || 'Unable to save shift reconciliation.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="p-6 text-sm text-surface-on-variant">Loading your shift...</div>;
  if (!workspace) return <div className="p-4 sm:p-6"><PageHeader title="My Shift" subtitle="Your attendance, tasks, and shift close" />{error && <p role="alert" className="rounded-lg bg-error/10 p-3 text-sm text-error">{error}</p>}</div>;

  const allowedPhases = rolePhases[role] || rolePhases.foh;
  const visiblePhases = (checklist?.phases || []).filter((phase) => allowedPhases.includes(phase.id) && (phasesByShift[shift] || phasesByShift.morning).includes(phase.id));
  const checklistTasks = visiblePhases.flatMap((phase) => phase.tasks);
  const completedTasks = checklistTasks.filter((task) => task.completed).length;
  const reconciliationRows = Object.entries(handover?.reconciliation || {});
  const paymentChannelLabels = {
    cashFloat: 'Cash float',
    cashSales: 'Cash takings',
    mobileMoney: 'Lipa Namba',
    nfc: 'NFC',
    card: 'Card',
    bankTransfer: 'Bank transfer',
    other: 'Other',
  };
  const paymentCountStatus = (row) => row.countStatus === 'matched' ? 'Matched by 2 staff'
    : row.countStatus === 'pending-discrepancy' ? 'Counts differ · manager review needed'
      : row.countStatus === 'awaiting-second-staff'
        ? row.canSubmitCount ? 'One count saved · waiting for your count' : 'Your count is saved · waiting for second staff'
        : 'Awaiting counts';
  const shortfalls = reconciliationRows.filter(([key, row]) => key !== 'cashFloat' && row.actual !== '' && Number(row.actual) < Number(row.expected || 0));
  const inventoryCounts = handover?.inventoryCounts || [];
  const canManageShiftInventory = ['admin', 'manager', 'executive'].includes(role);
  const inventoryDiscrepancies = inventoryCounts.filter((row) => row.confirmationStatus === 'variance');
  const availableInventoryItems = inventoryItems.filter((item) => !inventoryCounts.some((row) => (
    Number(row.inventoryId) === Number(item.id) || inventoryName(row) === inventoryName(item)
  )));
  const inventorySearch = inventoryItemSearch.trim().toLowerCase();
  const matchingInventoryCounts = inventoryCounts
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => !inventorySearch || `${row.item} ${row.unit}`.toLowerCase().includes(inventorySearch));
  const matchingAvailableInventoryItems = availableInventoryItems.filter((item) => (
    !inventorySearch || `${item.name} ${item.unit || 'units'}`.toLowerCase().includes(inventorySearch)
  ));
  const paymentSummaries = ['cashSales', 'mobileMoney', 'nfc', 'card', 'bankTransfer', 'other'].map((key) => {
    const row = handover?.reconciliation?.[key] || {};
    const expected = Number(row.expected) || 0;
    const actual = row.actual === '' || row.actual == null ? null : Number(row.actual) || 0;
    return { key, label: paymentChannelLabels[key], expected, actual };
  });
  const schedule = workspace.active
    ? { start: workspace.active.scheduled_start_time, end: workspace.active.scheduled_end_time }
    : { start: workspace.shift?.start, end: workspace.shift?.end };
  const canClockToday = date === workspace.date;
  const isFullDayStaff = /(?:full|all|whole)[ -]*day/i.test(String(workspace.staff?.shift || ''));
  const availableShifts = isFullDayStaff || shift === 'full_day' ? ['morning', 'evening', 'full_day'] : ['morning', 'evening'];
  const shiftTitle = shift === 'full_day' ? 'Full-day' : shift === 'evening' ? 'Evening' : 'Morning';

  return (
    <main className="min-w-0 space-y-4 p-3 sm:p-6">
      <PageHeader mobileStack title="My Shift" subtitle={`${workspace.staff.name} · ${workspace.staff.role} · Your daily operations and attendance`} />
      {error && <div role="alert" className="rounded-lg border border-error/30 bg-error/10 px-3 py-2 text-sm font-semibold text-error">{error}</div>}
      {message && <div role="status" className="rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-sm font-semibold text-success">{message}</div>}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <label className="text-xs font-semibold">Business date<input type="date" value={date} onChange={(event) => setDate(event.target.value)} className="input-field mt-1 block" /></label>
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-surface-on-variant">Shift</span>
          <div className="flex rounded-lg border border-outline-variant p-1" role="group" aria-label="Select shift">
            {availableShifts.map((option) => <button key={option} type="button" disabled={Boolean(workspace.active)} onClick={() => setShift(option)} aria-pressed={shift === option} className={`rounded-md px-3 py-2 text-xs font-bold capitalize disabled:cursor-not-allowed disabled:opacity-60 ${shift === option ? 'bg-primary text-white' : 'text-surface-on-variant'}`}>{option === 'full_day' ? 'Full day' : option}</button>)}
          </div>
        </div>
      </div>

      <section className="grid gap-4 lg:grid-cols-[1.2fr_2fr]" aria-label="Shift attendance and timing analytics">
        <Card className="border-l-4 border-l-primary p-4 sm:p-5">
          <div className="flex items-start justify-between gap-3">
            <div><p className="text-[10px] font-bold uppercase tracking-wider text-primary">{workspace.active ? `${shiftTitle} shift in progress` : 'Shift status'}</p><h2 className="mt-1 font-display text-lg font-bold">{workspace.active ? 'You are clocked in' : `Ready for ${shiftTitle} shift`}</h2><p className="mt-1 text-xs text-surface-on-variant">{schedule.start || 'Schedule not set'}{schedule.end ? ` to ${schedule.end}` : ''}</p></div>
            <Clock3 size={22} className={workspace.active ? 'text-success' : 'text-surface-on-variant'} />
          </div>
          {workspace.active?.late_minutes > 0 && <p className="mt-3 flex items-center gap-2 rounded-md bg-amber-50 p-2 text-xs font-semibold text-amber-900"><AlertTriangle size={14} />{workspace.active.late_minutes} minutes late at clock-in</p>}
          <Button type="button" disabled={working || !canClockToday} onClick={clock} className="mt-4 w-full">{workspace.active ? <LogOut size={15} /> : <LogIn size={15} />}{!canClockToday ? 'Clock actions are for today' : working ? 'Recording...' : workspace.active ? 'Clock out' : `Clock in · ${workspace.shift?.label || shift}`}</Button>
          <p className="mt-2 text-[10px] text-surface-on-variant">Clock times use the restaurant timezone. Late arrival and overtime compare against the schedule set by your manager.</p>
        </Card>
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {[
            ['Hours worked · 30 days', `${workspace.metrics.hours}h`],
            ['On-time shifts', workspace.metrics.punctuality == null ? '—' : `${workspace.metrics.punctuality}%`],
            ['Late arrivals', `${workspace.metrics.lateShifts} · ${workspace.metrics.lateMinutes}m`],
            ['Overtime recorded', displayMinutes(workspace.metrics.overtimeMinutes)],
          ].map(([label, value]) => <Card key={label} className="p-3 sm:p-4"><p className="text-[10px] font-bold uppercase tracking-wide text-surface-on-variant">{label}</p><p className="mt-2 font-display text-xl font-bold">{value}</p><p className="mt-1 text-[10px] text-surface-on-variant">Last 30 days · {workspace.metrics.shifts} closed shifts</p></Card>)}
        </div>
      </section>

      <section className="grid min-w-0 gap-4 xl:grid-cols-2">
        <Card className="min-w-0 p-4 sm:p-5">
          <div className="mb-3 flex items-start justify-between gap-3"><div><p className="text-[10px] font-bold uppercase tracking-wider text-primary">My assignments</p><h2 className="mt-1 font-display font-bold">Tasks from team Kanban</h2></div><span className="rounded-full bg-surface-container-low px-2 py-1 text-xs font-bold">{workspace.tasks.length}</span></div>
          <div className="space-y-2">{workspace.tasks.length ? workspace.tasks.map((task) => (
            <article key={task.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-outline-variant p-3">
              <div className="min-w-0 flex-1"><h3 className="text-sm font-semibold">{task.title}</h3><p className="mt-1 text-xs text-surface-on-variant">{task.category || task.task_type || 'Task'} · {task.due_date || 'No due date'}{task.priority ? ` · ${task.priority}` : ''}</p>{task.description && <p className="mt-1 text-xs text-surface-on-variant">{task.description}</p>}</div>
              <select aria-label={`Update task ${task.title}`} value={task.status} onChange={(event) => updateTask(task, event.target.value)} className="input-field w-auto min-w-32 text-xs"><option value="open">To do</option>{task.task_type === 'kanban' && <><option value="in_progress">In progress</option><option value="blocked">Blocked</option></>}<option value="completed">Done</option></select>
            </article>
          )) : <p className="rounded-lg bg-surface-container-low p-4 text-sm text-surface-on-variant">No open tasks assigned to you.</p>}</div>
        </Card>

        <Card className="min-w-0 p-4 sm:p-5">
          <div className="mb-3 flex items-start justify-between gap-3"><div><p className="text-[10px] font-bold uppercase tracking-wider text-primary">Daily operating rhythm</p><h2 className="mt-1 font-display font-bold">My shift checklist</h2><p className="mt-1 text-xs text-surface-on-variant">{completedTasks} of {checklistTasks.length} steps complete</p></div><ClipboardCheck size={18} className="text-primary" /></div>
          <div className="mb-3 h-2 overflow-hidden rounded-full bg-surface-container-high" role="progressbar" aria-label="Shift checklist progress" aria-valuemin={0} aria-valuemax={checklistTasks.length} aria-valuenow={completedTasks}><div className="h-full bg-primary" style={{ width: `${checklistTasks.length ? completedTasks / checklistTasks.length * 100 : 0}%` }} /></div>
          <div className="max-h-[360px] space-y-3 overflow-y-auto">{visiblePhases.map((phase) => <section key={phase.id}><h3 className="mb-1 text-[10px] font-bold uppercase tracking-wide text-surface-on-variant">{phase.title} · {phase.time}</h3><div className="space-y-1">{phase.tasks.map((task) => <label key={task.key} className="flex cursor-pointer items-start gap-2 rounded-md border border-outline-variant/60 p-2 text-xs"><input type="checkbox" checked={task.completed} onChange={() => toggleChecklistTask(phase, task)} className="mt-0.5 accent-primary" /><span className={task.completed ? 'text-surface-on-variant line-through' : ''}>{task.label}</span>{task.completed && <CheckCircle2 size={14} className="ml-auto shrink-0 text-success" />}</label>)}</div></section>)}{!visiblePhases.length && <p className="text-sm text-surface-on-variant">No checklist steps are assigned to this shift.</p>}</div>
        </Card>
      </section>

      <form onSubmit={saveHandover} className="space-y-4">
        <Card className="min-w-0 p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-3"><div><p className="text-[10px] font-bold uppercase tracking-wider text-primary">Till close · TZS</p><h2 className="mt-1 font-display font-bold">Payment reconciliation</h2><p className="mt-1 text-xs text-surface-on-variant">Compare expected POS totals with counted amounts. Add a note for any variance.</p></div><CircleDollarSign size={20} className="text-primary" /></div>
          {shortfalls.length > 0 && <div role="alert" className="mb-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900"><ShieldAlert size={15} className="mt-0.5 shrink-0" /><span>{shortfalls.map(([key]) => paymentChannelLabels[key] || key.replace(/([A-Z])/g, ' $1')).join(', ')} is below the expected POS total. Recount the till and add a handover note.</span></div>}
          <div className="mb-3 hidden gap-2 2xl:grid 2xl:grid-cols-3">{paymentSummaries.map(({ key, label, expected, actual }) => {
            const variance = actual === null ? null : actual - expected;
            return <div key={key} className="rounded-lg bg-surface-container-low p-3" aria-label={`Expected ${label} summary`}>
              <p className="text-[10px] font-bold uppercase text-surface-on-variant">Expected {label}</p>
              <p className="mt-1 text-sm font-bold">{expected.toLocaleString()} TZS</p>
              <p className="mt-1 text-[11px] text-surface-on-variant">Counted: {actual === null ? '—' : `${actual.toLocaleString()} TZS`}</p>
              <p className={`mt-1 text-[11px] font-semibold ${variance === null ? 'text-surface-on-variant' : variance === 0 ? 'text-success' : 'text-error'}`}>Variance: {variance === null ? '—' : `${variance.toLocaleString()} TZS`}</p>
            </div>;
          })}</div>
          <div className="space-y-1.5 2xl:hidden">
            {reconciliationRows.map(([key, row]) => {
              const expected = Number(row.expected) || 0;
              const actual = Number(row.actual) || 0;
              const label = paymentChannelLabels[key] || key.replace(/([A-Z])/g, ' $1');
              return <article key={key} className="rounded-lg border border-outline-variant bg-white p-2.5">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-1">
                  <h3 className="text-xs font-bold capitalize">{label}</h3>
                  <span className={`text-[10px] font-bold ${row.actual === '' ? 'text-surface-on-variant' : actual - expected === 0 ? 'text-success' : 'text-error'}`}>Variance: {row.actual === '' ? '—' : `${(actual - expected).toLocaleString()} TZS`}</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="text-[10px] font-semibold">Expected
                    {key === 'cashFloat'
                      ? <input aria-label={`Expected cash float for ${key}`} type="number" min="0" step="1" value={row.expected ?? ''} onChange={(event) => updateReconciliation(key, 'expected', event.target.value)} className="input-field mt-0.5 w-full px-2 py-1.5 text-xs" />
                      : <span aria-label={`Auto-calculated expected POS total for ${label}`} className="mt-0.5 block rounded-lg bg-surface-container-low px-2 py-1.5 text-xs font-semibold">{expected.toLocaleString()} TZS</span>}
                  </label>
                  <label className="text-[10px] font-semibold">Actual count
                    <input aria-label={`Actual ${key === 'cashSales' ? 'cash takings counted' : key === 'mobileMoney' ? 'Lipa Namba statement total' : 'count'} for ${label}`} type="number" min="0" step="1" value={row.actual ?? ''} disabled={!row.canSubmitCount} onChange={(event) => updateReconciliation(key, 'actual', event.target.value)} className="input-field mt-0.5 w-full px-2 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-70" />
                  </label>
                </div>
                <details className="mt-1.5 text-[10px]">
                  <summary className="cursor-pointer font-semibold text-surface-on-variant">{row.notes ? 'Edit note' : 'Add note'}</summary>
                  <input aria-label={`Notes for ${label}`} value={row.notes || ''} disabled={!row.canSubmitCount} onChange={(event) => updateReconciliation(key, 'notes', event.target.value)} className="input-field mt-1 w-full min-w-0 px-2 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-70" />
                </details>
                <p className="mt-1 text-[9px] text-surface-on-variant">{row.canSubmitCount ? paymentCountStatus(row) : `${paymentCountStatus(row)}. Contact a manager if it needs correction.`}</p>
              </article>;
            })}
          </div>
          <div className="hidden overflow-x-auto 2xl:block">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead><tr className="border-b border-outline-variant text-surface-on-variant"><th className="py-2">Payment channel</th><th className="py-2">Expected POS total</th><th className="py-2">Actual cash / account count</th><th className="py-2">Variance</th><th className="py-2">Notes</th></tr></thead>
              <tbody>{reconciliationRows.map(([key, row]) => {
                const expected = Number(row.expected) || 0;
                const actual = Number(row.actual) || 0;
                return <tr key={key} className="border-b border-outline-variant/50"><td className="py-2 font-semibold capitalize">{paymentChannelLabels[key] || key.replace(/([A-Z])/g, ' $1')}<p className="text-[10px] font-normal text-surface-on-variant">{paymentCountStatus(row)}</p></td><td className="py-2">{key === 'cashFloat' ? <input aria-label={`Expected cash float for ${key}`} type="number" min="0" step="1" value={row.expected ?? ''} onChange={(event) => updateReconciliation(key, 'expected', event.target.value)} className="input-field w-36" /> : <span aria-label={`Auto-calculated expected POS total for ${paymentChannelLabels[key] || key}`} className="font-semibold">{expected.toLocaleString()} TZS</span>}</td><td className="py-2"><input aria-label={`Actual ${key === 'cashSales' ? 'cash takings counted' : key === 'mobileMoney' ? 'Lipa Namba statement total' : 'count'} for ${paymentChannelLabels[key] || key}`} type="number" min="0" step="1" value={row.actual ?? ''} disabled={!row.canSubmitCount} onChange={(event) => updateReconciliation(key, 'actual', event.target.value)} className="input-field w-32 disabled:cursor-not-allowed disabled:opacity-70" /></td><td className={`py-2 font-bold ${row.actual === '' ? '' : actual - expected === 0 ? 'text-success' : 'text-error'}`}>{row.actual === '' ? '—' : `${(actual - expected).toLocaleString()} TZS`}</td><td className="py-2"><input aria-label={`Notes for ${paymentChannelLabels[key] || key}`} value={row.notes || ''} disabled={!row.canSubmitCount} onChange={(event) => updateReconciliation(key, 'notes', event.target.value)} className="input-field min-w-24 disabled:cursor-not-allowed disabled:opacity-70" /></td></tr>;
              })}</tbody>
            </table>
          </div>
        </Card>

        <Card className="min-w-0 p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-3"><div><p className="text-[10px] font-bold uppercase tracking-wider text-primary">Inventory close</p><h2 className="mt-1 font-display font-bold">Stock count</h2><p className="mt-1 text-xs text-surface-on-variant">Opening and closing readings are saved for this shift and do not change live inventory. Only prep added for inventory-linked items changes system stock.</p></div><PackageCheck size={20} className="text-primary" /></div>
          <div className="sticky top-[58px] z-20 -mx-4 mb-3 grid grid-cols-2 gap-2 border-b border-outline-variant bg-white/95 px-4 py-2 shadow-sm backdrop-blur sm:static sm:mx-0 sm:grid-cols-4 sm:border-0 sm:bg-transparent sm:p-0 sm:shadow-none">
            <label className="col-span-2 min-w-0 sm:col-span-1">
              <span className="sr-only">Find inventory items</span>
              <input
                type="search"
                value={inventoryItemSearch}
                onChange={(event) => {
                  setInventoryItemSearch(event.target.value);
                  setSelectedInventoryId('');
                }}
                placeholder="Search stock items"
                className="input-field w-full min-w-0"
              />
            </label>
            <label className="col-span-2 min-w-0 sm:col-span-1">
              <span className="sr-only">Select an item to add to count</span>
              <select id="shift-inventory-item" value={selectedInventoryId} onChange={(event) => setSelectedInventoryId(event.target.value)} className="input-field w-full min-w-0">
                <option value="">{matchingAvailableInventoryItems.length ? 'Choose item to add' : inventorySearch ? 'No matching items to add' : 'All items are counted'}</option>
                {matchingAvailableInventoryItems.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.quantity} {item.unit || 'units'}</option>)}
              </select>
            </label>
            <Button type="button" variant="secondary" disabled={!handover} onClick={() => { setStockItemError(''); setShowStockItemModal(true); }} className="w-full min-w-0 whitespace-nowrap px-2 text-xs"><Plus size={14} />New stock item</Button>
            <Button type="button" variant="secondary" disabled={!selectedInventoryId} onClick={addInventoryCount} className="w-full min-w-0 whitespace-nowrap px-2 text-xs"><PackageCheck size={14} />Add to count</Button>
          </div>
          {inventoryDiscrepancies.length > 0 && <div role="alert" className="mb-3 rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-950">
            <div className="flex items-center gap-2"><AlertTriangle size={15} />Stock variance recorded. The system count is not overwritten by opening or closing counts; investigate the staff explanation and inventory activity.</div>
            {inventoryDiscrepancies.map((row) => <p key={row.inventoryId || row.item} className="mt-1">{row.item}: live {row.liveQuantity ?? row.expectedQuantity ?? '—'} {row.unit}; {row.staffCounts.filter((count) => count.opening !== '' && count.opening != null || count.closing !== '' && count.closing != null).map((count) => `${count.staffName}: opening ${count.opening === '' ? '—' : count.opening} / close ${count.closing === '' ? '—' : count.closing} ${row.unit}; ${[count.openingReason, count.closingReason].filter(Boolean).join(' · ') || 'reason recorded'}`).join(' · ')}</p>)}
          </div>}
          <div className="hidden overflow-x-auto 2xl:block">
            <table className="w-full min-w-[1400px] text-left text-xs">
              <thead><tr className="border-b border-outline-variant text-surface-on-variant">
                <th className="py-2">Item</th><th className="py-2">Unit</th><th className="py-2">Live system stock</th>
                <th className="py-2">Opening count</th><th className="py-2">Added prep</th><th className="py-2">Closing count</th>
                <th className="min-w-[320px] py-2">Closing by storage location</th><th className="py-2">Status</th><th className="py-2">Staff count record</th>
              </tr></thead>
              <tbody>{matchingInventoryCounts.map(({ row, index }) => {
                const { liveQuantity, prepDelta, openingExpected, closingExpected, hasOpeningVariance, hasClosingVariance } = getInventoryCountMetrics(row);
                const canRemove = canManageShiftInventory || !row.staffCounts?.length;
                return (
                  <tr key={row.clientKey || index} className="border-b border-outline-variant/50">
                    <td className="py-2 font-semibold"><div className="flex items-center justify-between gap-2"><span>{row.item || 'Stock item'}</span><button type="button" disabled={!canRemove} onClick={() => removeInventoryCount(index)} title={canRemove ? `Remove ${row.item} from this shift` : 'This item has submitted staff counts and cannot be removed'} aria-label={`Remove ${row.item} from this shift`} className="rounded-md p-1.5 text-error hover:bg-error/5 disabled:cursor-not-allowed disabled:opacity-40"><Trash2 size={14} /></button></div></td>
                    <td className="py-2">{row.unit || 'units'}</td>
                    <td className="py-2 font-semibold">{liveQuantity ?? '—'} {row.unit}</td>
                    <td className="py-2">
                      <input aria-label={`Opening count ${row.item || 'stock item'}`} type="number" min="0" step="any" value={row.opening ?? ''} onChange={(event) => updateInventoryCount(index, 'opening', event.target.value)} className="input-field w-24" />
                      <p className="mt-1 text-[10px] text-surface-on-variant">System at opening: {openingExpected ?? '—'} {row.unit}</p>
                      {hasOpeningVariance && <p className="mt-1 text-[10px] font-semibold text-error">Different from system stock. Explain why.</p>}
                      <input aria-label={`Reason for opening variance ${row.item || 'stock item'}`} required={hasOpeningVariance} maxLength={500} value={row.openingReason || ''} onChange={(event) => updateInventoryCount(index, 'openingReason', event.target.value)} placeholder={hasOpeningVariance ? 'Required: explain difference' : 'Reason if different'} className="input-field mt-1 w-44" />
                    </td>
                    <td className="py-2">
                      <input aria-label={`Added prep ${row.item || 'stock item'}`} type="number" min="0" step="any" value={row.added ?? ''} onChange={(event) => updateInventoryCount(index, 'added', event.target.value)} className="input-field w-24" />
                      <p className="mt-1 text-[10px] text-surface-on-variant">System change: {prepDelta > 0 ? '+' : ''}{prepDelta} {row.unit}</p>
                    </td>
                    <td className="py-2">
                      <input aria-label={`Closing count ${row.item || 'stock item'}`} type="number" min="0" step="any" value={row.closing ?? ''} onChange={(event) => updateInventoryCount(index, 'closing', event.target.value)} className="input-field w-24" />
                      <p className="mt-1 text-[10px] text-surface-on-variant">System after prep: {closingExpected ?? '—'} {row.unit}</p>
                      {hasClosingVariance && <p className="mt-1 text-[10px] font-semibold text-error">Different from system stock. Explain why.</p>}
                      <input aria-label={`Reason for closing variance ${row.item || 'stock item'}`} required={hasClosingVariance} maxLength={500} value={row.closingReason || ''} onChange={(event) => updateInventoryCount(index, 'closingReason', event.target.value)} placeholder={hasClosingVariance ? 'Required: explain difference' : 'Reason if different'} className="input-field mt-1 w-44" />
                    </td>
                    <td className="py-2">
                      <div className="grid grid-cols-3 gap-2">{shiftStorageLocations.map(({ column, label }) => <label key={column} className="min-w-0 text-[10px] text-surface-on-variant">{label}<input aria-label={`${label} count for ${row.item || 'stock item'}`} type="number" min="0" step="any" value={row.storageCounts?.[column] ?? ''} onChange={(event) => updateInventoryStorageCount(index, column, event.target.value)} className="input-field mt-1 w-full px-2 py-1 text-xs" /></label>)}</div>
                      <p className="mt-1 text-[10px] text-surface-on-variant">Location counts are recorded for review; they do not overwrite live stock.</p>
                    </td>
                    <td className="py-2">
                      <select aria-label={`Status for ${row.item || 'stock item'}`} value={row.status || 'ok'} onChange={(event) => updateInventoryCount(index, 'status', event.target.value)} className="input-field">
                        <option value="ok">OK</option><option value="restock">Needs restock</option><option value="prep">Needs prep</option>
                      </select>
                      <p className={`mt-1 font-semibold ${row.confirmationStatus === 'variance' ? 'text-error' : 'text-success'}`}>
                        {row.confirmationStatus === 'variance' ? 'Variance · reason recorded' : row.confirmationStatus === 'matches' ? 'Matches system' : row.confirmationStatus === 'unverified' ? 'Saved · no live item' : 'Not counted'}
                      </p>
                    </td>
                    <td className="py-2">
                      {row.staffCounts?.length > 0
                        ? row.staffCounts.map((count) => <p key={count.userId} className="mb-1">
                          <strong>{count.staffName}:</strong> open {count.opening === '' ? '—' : count.opening}
                          {count.openingExpectedQuantity != null ? ` / system ${count.openingExpectedQuantity}` : ''}
                          {' · '}prep +{count.added || 0}
                          {' · '}close {count.closing === '' ? '—' : count.closing}
                          {count.closingExpectedQuantity != null ? ` / system ${count.closingExpectedQuantity}` : ''}
                          {[count.openingReason, count.closingReason].filter(Boolean).map((reason) => ` · ${reason}`).join('')}
                        </p>)
                        : <span className="text-surface-on-variant">No count submitted.</span>}
                    </td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
          <div className="space-y-2 2xl:hidden">
            {matchingInventoryCounts.map(({ row, index }) => {
              const { liveQuantity, prepDelta, openingExpected, closingExpected, hasOpeningVariance, hasClosingVariance } = getInventoryCountMetrics(row);
              const hasStorageCounts = shiftStorageLocations.some(({ column }) => row.storageCounts?.[column] !== '' && row.storageCounts?.[column] != null);
              const canRemove = canManageShiftInventory || !row.staffCounts?.length;
              return (
                <article key={row.clientKey || index} className="rounded-xl border border-outline-variant bg-white p-2.5">
                  <div className="flex min-w-0 items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="break-words text-xs font-bold">{row.item || 'Stock item'}</h3>
                      <p className="mt-0.5 text-[10px] text-surface-on-variant">Live stock: <strong className="text-surface-on">{liveQuantity ?? '—'} {row.unit || 'units'}</strong></p>
                    </div>
                    <div className="flex shrink-0 items-start gap-2">
                      <button type="button" disabled={!canRemove} onClick={() => removeInventoryCount(index)} title={canRemove ? `Remove ${row.item} from this shift` : 'This item has submitted staff counts and cannot be removed'} aria-label={`Remove ${row.item} from this shift`} className="mt-4 flex items-center gap-1 rounded-md p-1.5 text-[10px] font-semibold text-error hover:bg-error/5 disabled:cursor-not-allowed disabled:opacity-40"><Trash2 size={14} /><span>Remove</span></button>
                      <label className="w-28 text-[10px] font-semibold text-surface-on-variant">Status
                        <select aria-label={`Status for ${row.item || 'stock item'}`} value={row.status || 'ok'} onChange={(event) => updateInventoryCount(index, 'status', event.target.value)} className="input-field mt-0.5 w-full px-2 py-1 text-xs">
                          <option value="ok">OK</option><option value="restock">Needs restock</option><option value="prep">Needs prep</option>
                        </select>
                      </label>
                    </div>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 xl:grid-cols-3">
                    <div className="min-w-0 rounded-lg bg-surface-container-low p-2">
                      <label className="block text-[10px] font-semibold">Opening count
                        <input aria-label={`Opening count ${row.item || 'stock item'}`} type="number" min="0" step="any" value={row.opening ?? ''} onChange={(event) => updateInventoryCount(index, 'opening', event.target.value)} className="input-field mt-0.5 w-full px-2 py-1.5 text-xs" />
                      </label>
                      <p className="mt-0.5 text-[9px] text-surface-on-variant">System: {openingExpected ?? '—'} {row.unit}</p>
                      {hasOpeningVariance
                        ? <label className="mt-1 block text-[9px] font-semibold text-error">Required reason
                          <input aria-label={`Reason for opening variance ${row.item || 'stock item'}`} required maxLength={500} value={row.openingReason || ''} onChange={(event) => updateInventoryCount(index, 'openingReason', event.target.value)} placeholder="Explain opening difference" className="input-field mt-0.5 w-full min-w-0 px-2 py-1.5 text-xs" />
                        </label>
                        : <details className="mt-1 text-[9px]">
                          <summary className="cursor-pointer font-semibold text-surface-on-variant">{row.openingReason ? 'Edit reason' : 'Add reason if different'}</summary>
                          <input aria-label={`Reason for opening variance ${row.item || 'stock item'}`} maxLength={500} value={row.openingReason || ''} onChange={(event) => updateInventoryCount(index, 'openingReason', event.target.value)} placeholder="Reason if different" className="input-field mt-1 w-full min-w-0 px-2 py-1.5 text-xs" />
                        </details>}
                    </div>
                    <div className="min-w-0 rounded-lg bg-surface-container-low p-2">
                      <label className="block text-[10px] font-semibold">Added prep
                        <input aria-label={`Added prep ${row.item || 'stock item'}`} type="number" min="0" step="any" value={row.added ?? ''} onChange={(event) => updateInventoryCount(index, 'added', event.target.value)} className="input-field mt-0.5 w-full px-2 py-1.5 text-xs" />
                      </label>
                      <p className="mt-0.5 text-[9px] text-surface-on-variant">System change: {prepDelta > 0 ? '+' : ''}{prepDelta} {row.unit}</p>
                    </div>
                    <div className="col-span-2 min-w-0 rounded-lg bg-surface-container-low p-2 xl:col-span-1">
                      <label className="block text-[10px] font-semibold">Closing count
                        <input aria-label={`Closing count ${row.item || 'stock item'}`} type="number" min="0" step="any" value={row.closing ?? ''} onChange={(event) => updateInventoryCount(index, 'closing', event.target.value)} className="input-field mt-0.5 w-full px-2 py-1.5 text-xs" />
                      </label>
                      <p className="mt-0.5 text-[9px] text-surface-on-variant">System: {closingExpected ?? '—'} {row.unit}</p>
                      {hasClosingVariance
                        ? <label className="mt-1 block text-[9px] font-semibold text-error">Required reason
                          <input aria-label={`Reason for closing variance ${row.item || 'stock item'}`} required maxLength={500} value={row.closingReason || ''} onChange={(event) => updateInventoryCount(index, 'closingReason', event.target.value)} placeholder="Explain closing difference" className="input-field mt-0.5 w-full min-w-0 px-2 py-1.5 text-xs" />
                        </label>
                        : <details className="mt-1 text-[9px]">
                          <summary className="cursor-pointer font-semibold text-surface-on-variant">{row.closingReason ? 'Edit reason' : 'Add reason if different'}</summary>
                          <input aria-label={`Reason for closing variance ${row.item || 'stock item'}`} maxLength={500} value={row.closingReason || ''} onChange={(event) => updateInventoryCount(index, 'closingReason', event.target.value)} placeholder="Reason if different" className="input-field mt-1 w-full min-w-0 px-2 py-1.5 text-xs" />
                        </details>}
                    </div>
                    <details className="col-span-2 min-w-0 text-[10px] xl:col-span-3">
                      <summary className="cursor-pointer rounded-lg bg-surface-container-low p-2 font-semibold">{`Closing by storage location${hasStorageCounts ? ' · counts entered' : ''}`}</summary>
                      <div className="mt-1 rounded-lg bg-surface-container-low p-2">
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                          {shiftStorageLocations.map(({ column, label }) => <label key={column} className="min-w-0 text-[9px] text-surface-on-variant">{label}<input aria-label={`${label} count for ${row.item || 'stock item'}`} type="number" min="0" step="any" value={row.storageCounts?.[column] ?? ''} onChange={(event) => updateInventoryStorageCount(index, column, event.target.value)} className="input-field mt-0.5 w-full px-2 py-1 text-xs" /></label>)}
                        </div>
                        <p className="mt-1 text-[9px] text-surface-on-variant">For review only; location counts do not overwrite live stock.</p>
                      </div>
                    </details>
                    {row.staffCounts?.length > 0
                      ? <details className="col-span-2 min-w-0 text-[10px] xl:col-span-3">
                        <summary className="cursor-pointer font-semibold">Staff count record · {row.staffCounts.length}</summary>
                        <div className="mt-1 rounded-lg bg-surface-container-low p-2">
                          {row.staffCounts.map((count) => <p key={count.userId} className="break-words text-[10px]">
                          <strong>{count.staffName}:</strong> open {count.opening === '' ? '—' : count.opening}
                          {count.openingExpectedQuantity != null ? ` / system ${count.openingExpectedQuantity}` : ''}
                          {' · '}prep +{count.added || 0}
                          {' · '}close {count.closing === '' ? '—' : count.closing}
                          {count.closingExpectedQuantity != null ? ` / system ${count.closingExpectedQuantity}` : ''}
                          {[count.openingReason, count.closingReason].filter(Boolean).map((reason) => ` · ${reason}`).join('')}
                          </p>)}
                        </div>
                      </details>
                      : <p className="col-span-2 text-[9px] text-surface-on-variant xl:col-span-3">No staff count submitted.</p>}
                  </div>
                </article>
              );
            })}
          </div>
          {matchingInventoryCounts.length === 0 && <p className="py-4 text-center text-sm text-surface-on-variant">{inventoryCounts.length === 0 ? 'No items selected. Add items from live inventory to count this shift.' : 'No stock counts match your search.'}</p>}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3"><p className="flex items-center gap-2 text-[11px] text-surface-on-variant"><ShieldAlert size={14} />A variance requires an explanation. Only prep additions change inventory; counts and storage observations never do.</p><Button type="submit" disabled={saving || !handover}><Save size={14} />{saving ? 'Saving...' : 'Save shift close'}</Button></div>
        </Card>
      </form>

      <Modal isOpen={showStockItemModal} onClose={() => setShowStockItemModal(false)} title="Add stock item">
        <form onSubmit={saveNewStockItem} className="space-y-4">
          <Input label="Item name" value={newStockItem.name} onChange={(event) => setNewStockItem((current) => ({ ...current, name: event.target.value }))} autoFocus required />
          <Input label="Unit" value={newStockItem.unit} onChange={(event) => setNewStockItem((current) => ({ ...current, unit: event.target.value }))} placeholder="e.g. units, kg, loaves" required />
          <p className="text-xs text-surface-on-variant">The item starts at zero live stock and is added to this shift’s count automatically. Enter the count, then save the shift close; only Added prep changes live stock.</p>
          {stockItemError && <p className="text-sm text-error" role="alert">{stockItemError}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setShowStockItemModal(false)}>Cancel</Button>
            <Button type="submit" disabled={creatingStockItem || !handover}>{creatingStockItem ? 'Adding...' : 'Create stock item'}</Button>
          </div>
        </form>
      </Modal>

      <Card className="p-4 sm:p-5">
        <div className="mb-3 flex items-center gap-2"><Clock3 size={17} className="text-primary" /><div><h2 className="font-display font-bold">Recent attendance</h2><p className="text-xs text-surface-on-variant">Schedule adherence from your last 30 days.</p></div></div>
        <div className="space-y-2 2xl:hidden">
          {workspace.history.slice(0, 10).map((entry) => <article key={entry.id} className="rounded-lg border border-outline-variant bg-white p-3">
            <div className="flex items-start justify-between gap-2"><strong className="text-xs">{entry.shift_date}</strong><span className="text-[11px] capitalize text-surface-on-variant">{entry.notes || '-'}</span></div>
            <div className="mt-2 grid grid-cols-2 gap-2 text-[11px]">
              <p><span className="text-surface-on-variant">Clock in: </span>{entry.start_time || '-'}</p>
              <p><span className="text-surface-on-variant">Clock out: </span>{entry.end_time || 'In progress'}</p>
              <p><span className="text-surface-on-variant">Late: </span>{entry.late_minutes ? `${entry.late_minutes} min` : 'On time'}</p>
              <p><span className="text-surface-on-variant">Overtime: </span>{entry.overtime_minutes ? `${entry.overtime_minutes} min` : '-'}</p>
            </div>
          </article>)}
          {!workspace.history.length && <p className="py-4 text-sm text-surface-on-variant">No recent clock records.</p>}
        </div>
        <div className="hidden overflow-x-auto 2xl:block"><table className="w-full min-w-[560px] text-left text-xs"><thead><tr className="border-b border-outline-variant text-surface-on-variant"><th className="py-2">Date</th><th className="py-2">Shift</th><th className="py-2">Clock in</th><th className="py-2">Clock out</th><th className="py-2">Late</th><th className="py-2">Overtime</th></tr></thead><tbody>{workspace.history.slice(0, 10).map((entry) => <tr key={entry.id} className="border-b border-outline-variant/50"><td className="py-2">{entry.shift_date}</td><td className="py-2 capitalize">{entry.notes || '-'}</td><td className="py-2">{entry.start_time || '-'}</td><td className="py-2">{entry.end_time || 'In progress'}</td><td className="py-2">{entry.late_minutes ? `${entry.late_minutes} min` : 'On time'}</td><td className="py-2">{entry.overtime_minutes ? `${entry.overtime_minutes} min` : '-'}</td></tr>)}</tbody></table>{!workspace.history.length && <p className="py-4 text-sm text-surface-on-variant">No recent clock records.</p>}</div>
      </Card>
    </main>
  );
}