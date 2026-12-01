import { useState, useEffect } from 'react';
import PageHeader from '../../components/layout/PageHeader';
import Card from '../../components/ui/Card';
import StatCard from '../../components/ui/StatCard';
import StatusBadge from '../../components/ui/StatusBadge';
import Button from '../../components/ui/Button';
import ShiftProgressAvatar from '../../components/ShiftProgressAvatar';
import { api } from '../../api/client';
import { Users, Clock, AlertTriangle, UserCheck, Trash2, LogIn, LogOut, ClipboardCheck, Edit3, Plus, Save, X } from 'lucide-react';
import { useWebSocket } from '../../hooks/useWebSocket';
import useAuthStore from '../../store/useAuthStore';
import { isPageAllowedForUser } from '../../utils/roleAccess';

const isFullDayShift = (value) => /(?:full|all|whole)[ -]*day/i.test(String(value || ''));
const fullDayWeekdays = [
  ['monday', 'Monday'], ['tuesday', 'Tuesday'], ['wednesday', 'Wednesday'],
  ['thursday', 'Thursday'], ['friday', 'Friday'], ['saturday', 'Saturday'], ['sunday', 'Sunday'],
];

function emptyFullDaySchedule() {
  return {
    enabled: false,
    weekdays: Object.fromEntries(fullDayWeekdays.map(([day]) => [day, { enabled: false, start: '', end: '' }])),
  };
}

function toTimeInput(value) {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (!match) return '';
  let hour = Number(match[1]);
  if (match[3]) hour = hour % 12 + (match[3].toUpperCase() === 'PM' ? 12 : 0);
  return `${String(hour).padStart(2, '0')}:${match[2]}`;
}

export default function StaffTrackingPage({ embedded = false }) {
  const [tracking, setTracking] = useState({ staff: [], attendance: [], tasks: [] });
  const [loading, setLoading] = useState(true);
  const [taskForm, setTaskForm] = useState({ staffId: '', title: '', dueDate: '' });
  const [attendanceEdits, setAttendanceEdits] = useState({});
  const [checklist, setChecklist] = useState(null);
  const [checklistForm, setChecklistForm] = useState({ phaseId: '', label: '' });
  const [checklistEditor, setChecklistEditor] = useState(null);
  const [checklistSaving, setChecklistSaving] = useState(false);
  const [fullDaySchedule, setFullDaySchedule] = useState(emptyFullDaySchedule);
  const [fullDayScheduleSaving, setFullDayScheduleSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const currentUser = useAuthStore((state) => state.currentUser);
  const canManagePeople = isPageAllowedForUser(currentUser, '/management/people');

  const load = () => api.getStaffTracking().then(setTracking).catch((requestError) => setError(requestError.message || 'Unable to load staff tracking.')).finally(() => setLoading(false));
  const loadChecklistDefinitions = () => api.getOperationalChecklists(new Date().toLocaleDateString('en-CA'))
    .then(setChecklist)
    .catch((requestError) => setError(requestError.message || 'Unable to load checklist definitions.'));
  const loadFullDaySchedule = () => api.getFullDaySchedule()
    .then(setFullDaySchedule)
    .catch((requestError) => setError(requestError.message || 'Unable to load Full Day schedules.'));
  useEffect(() => {
    load();
    const timer = setInterval(load, 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { loadChecklistDefinitions(); }, []);
  useEffect(() => { if (canManagePeople) loadFullDaySchedule(); }, [canManagePeople]);
  useWebSocket((event) => {
    if (event === 'staff:updated') load();
  });

  const toggleClock = async (staff) => {
    try {
      setError('');
      const location = await new Promise((resolve) => {
        if (!navigator.geolocation) return resolve(null);
        navigator.geolocation.getCurrentPosition(
          ({ coords }) => resolve({ latitude: coords.latitude, longitude: coords.longitude }),
          () => resolve(null),
          { enableHighAccuracy: true, timeout: 8000, maximumAge: 300000 }
        );
      });
      await api.clockStaff(staff.id, staff.status === 'on-clock' ? 'out' : 'in', location);
      await load();
    } catch (requestError) {
      setError(requestError.message || 'Unable to update clock status.');
    }
  };

  const addTask = async (event) => {
    event.preventDefault();
    if (!taskForm.staffId || !taskForm.title.trim()) return;
    try {
      setError('');
      await api.createStaffTask(taskForm);
      setTaskForm({ staffId: '', title: '', dueDate: '' });
      await load();
    } catch (requestError) {
      setError(requestError.message || 'Unable to assign task.');
    }
  };

  const completeTask = async (id) => { try { await api.updateStaffTask(id, 'completed'); await load(); } catch (requestError) { setError(requestError.message || 'Unable to complete task.'); } };
  const resolveApprovalTask = async (id, status) => { try { await api.updateStaffTask(id, status); await load(); } catch (requestError) { setError(requestError.message || 'Unable to resolve approval.'); } };
  const saveAttendanceEdit = async (entry) => {
    const edit = attendanceEdits[entry.id] || {};
    const startTime = edit.startTime ?? toTimeInput(entry.login);
    const endTime = edit.endTime ?? toTimeInput(entry.logout);
    try {
      setError('');
      await api.correctStaffAttendance(entry.id, { startTime, endTime });
      setAttendanceEdits((current) => { const next = { ...current }; delete next[entry.id]; return next; });
      setMessage(`Attendance corrected for ${entry.staffName}.`);
      await load();
    } catch (requestError) {
      setError(requestError.message || 'Unable to correct attendance.');
    }
  };
  const saveChecklistItem = async (event) => {
    event.preventDefault();
    const phaseId = checklistForm.phaseId || checklist?.phases?.[0]?.id;
    const label = checklistForm.label.trim();
    if (!phaseId || !label) return;
    setChecklistSaving(true);
    try {
      await api.createOperationalChecklistTask(phaseId, label);
      setChecklistForm({ phaseId, label: '' });
      await loadChecklistDefinitions();
    } catch (requestError) {
      setError(requestError.message || 'Unable to add checklist item.');
    } finally {
      setChecklistSaving(false);
    }
  };
  const saveChecklistLabel = async (event) => {
    event.preventDefault();
    if (!checklistEditor?.label.trim()) return;
    setChecklistSaving(true);
    try {
      await api.updateOperationalChecklistTaskLabel(checklistEditor.key, checklistEditor.label.trim());
      setChecklistEditor(null);
      await loadChecklistDefinitions();
    } catch (requestError) {
      setError(requestError.message || 'Unable to update checklist item.');
    } finally {
      setChecklistSaving(false);
    }
  };
  const saveFullDaySchedule = async () => {
    setFullDayScheduleSaving(true);
    setError('');
    try {
      const saved = await api.updateFullDaySchedule(fullDaySchedule);
      setFullDaySchedule(saved);
      setMessage('Recurring Full Day schedule saved.');
      await load();
    } catch (requestError) {
      setError(requestError.message || 'Unable to save the Full Day schedule.');
    } finally {
      setFullDayScheduleSaving(false);
    }
  };
  const removeChecklistItem = async (task) => {
    if (!window.confirm(`Delete checklist item "${task.label}"?`)) return;
    try {
      await api.deleteOperationalChecklistTask(task.key);
      await loadChecklistDefinitions();
    } catch (requestError) {
      setError(requestError.message || 'Unable to delete checklist item.');
    }
  };
  const removeStaff = async (staff) => {
    if (!canManagePeople || !window.confirm(`Remove ${staff.name} from active staff?`)) return;
    try {
      setError('');
      await api.deleteStaff(staff.id);
      await load();
    } catch (requestError) {
      setError(requestError.message || 'Unable to remove staff member.');
    }
  };

  if (loading) return <div className="p-6 text-sm text-surface-on-variant">Loading staff...</div>;

  const staffMembers = tracking.staff;
  const onClock = staffMembers.filter((s) => s.status === 'on-clock');
  const approvalQueue = tracking.tasks.filter((task) => task.type === 'crm_approval' && !['completed', 'approved', 'rejected'].includes(task.status));

  return (
    <div className={embedded ? '' : 'p-4 sm:p-6'}>
      {!embedded && <PageHeader title="HR Staff Tracking" subtitle="Real-time workforce monitoring and shift management" />}
      {error && <div className="mb-4 rounded-xl border border-error/30 bg-error/10 px-4 py-3 text-sm font-semibold text-error" role="alert">{error}</div>}
      {message && <div className="mb-4 rounded-xl border border-success/30 bg-success/10 px-4 py-3 text-sm font-semibold text-success" role="status">{message}</div>}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard title="Total Staff" value={staffMembers.length} icon={Users} iconColor="primary" />
        <StatCard title="On Clock" value={onClock.length} icon={UserCheck} iconColor="green" />
        <StatCard title="Off Clock" value={staffMembers.filter((s) => s.status === 'off-clock').length} icon={Clock} />
        <StatCard title="No Show" value={staffMembers.filter((s) => s.status === 'no-show').length} icon={AlertTriangle} iconColor="red" />
      </div>

      {canManagePeople && (
        <Card className="mb-6">
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
            <div><h3 className="font-display text-sm font-bold">Recurring Full Day schedule</h3><p className="mt-1 max-w-3xl text-xs text-surface-on-variant">Set the regular clock-in and clock-out hours for Full Day staff by weekday. Changes apply to future clock-ins; existing attendance records stay unchanged. Unscheduled days do not block staff from clocking in. When this schedule is off, each staff member’s individual hours remain in use.</p></div>
            <Button size="sm" onClick={saveFullDaySchedule} disabled={fullDayScheduleSaving}><Save size={14} />{fullDayScheduleSaving ? 'Saving...' : 'Save schedule'}</Button>
          </div>
          <label className="mb-4 inline-flex items-center gap-2 text-sm font-semibold">
            <input type="checkbox" checked={Boolean(fullDaySchedule.enabled)} onChange={(event) => setFullDaySchedule((current) => ({ ...current, enabled: event.target.checked }))} />
            Use recurring Full Day hours
          </label>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {fullDayWeekdays.map(([day, label]) => {
              const hours = fullDaySchedule.weekdays?.[day] || { enabled: false, start: '', end: '' };
              return <section key={day} className="rounded-lg border border-outline-variant p-3">
                <label className="mb-2 flex items-center gap-2 text-sm font-semibold">
                  <input type="checkbox" checked={Boolean(hours.enabled)} disabled={!fullDaySchedule.enabled} onChange={(event) => setFullDaySchedule((current) => ({ ...current, weekdays: { ...current.weekdays, [day]: { ...hours, enabled: event.target.checked } } }))} />
                  {label}
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="text-[10px] font-semibold uppercase text-surface-on-variant">Starts<input aria-label={`${label} Full Day start time`} type="time" value={hours.start || ''} disabled={!fullDaySchedule.enabled || !hours.enabled} onChange={(event) => setFullDaySchedule((current) => ({ ...current, weekdays: { ...current.weekdays, [day]: { ...hours, start: event.target.value } } }))} className="input-field mt-1 w-full" /></label>
                  <label className="text-[10px] font-semibold uppercase text-surface-on-variant">Ends<input aria-label={`${label} Full Day end time`} type="time" value={hours.end || ''} disabled={!fullDaySchedule.enabled || !hours.enabled} onChange={(event) => setFullDaySchedule((current) => ({ ...current, weekdays: { ...current.weekdays, [day]: { ...hours, end: event.target.value } } }))} className="input-field mt-1 w-full" /></label>
                </div>
              </section>;
            })}
          </div>
        </Card>
      )}

      {canManagePeople && (
        <Card className="mb-6">
          <div className="mb-4 flex items-start justify-between gap-3">
            <div><h3 className="flex items-center gap-2 font-display text-sm font-bold"><ClipboardCheck size={16} className="text-primary" />Daily checklist definitions</h3><p className="mt-1 text-xs text-surface-on-variant">Add, rename, or remove shared checklist items here. Staff only record completion in My Shift.</p></div>
          </div>
          <form onSubmit={saveChecklistItem} className="mb-4 grid gap-2 sm:grid-cols-[minmax(150px,0.8fr)_1.8fr_auto]">
            <select aria-label="Checklist phase" required value={checklistForm.phaseId || checklist?.phases?.[0]?.id || ''} onChange={(event) => setChecklistForm({ ...checklistForm, phaseId: event.target.value })} className="input-field"><option value="" disabled>Select phase</option>{(checklist?.phases || []).map((phase) => <option key={phase.id} value={phase.id}>{phase.title}</option>)}</select>
            <input aria-label="New checklist item" required maxLength={240} value={checklistForm.label} onChange={(event) => setChecklistForm({ ...checklistForm, label: event.target.value })} placeholder="Add a checklist step" className="input-field" />
            <Button type="submit" size="sm" disabled={checklistSaving || !checklist?.phases?.length}><Plus size={14} />Add item</Button>
          </form>
          <div className="grid gap-3 lg:grid-cols-2">
            {(checklist?.phases || []).map((phase) => <section key={phase.id} className="rounded-lg border border-outline-variant p-3"><h4 className="mb-2 text-xs font-bold">{phase.title}<span className="ml-2 font-normal text-surface-on-variant">{phase.time}</span></h4><div className="space-y-2">{phase.tasks.map((task) => checklistEditor?.key === task.key ? (
              <form key={task.key} onSubmit={saveChecklistLabel} className="flex items-center gap-2"><input autoFocus required maxLength={240} aria-label="Edit checklist item" value={checklistEditor.label} onChange={(event) => setChecklistEditor({ ...checklistEditor, label: event.target.value })} className="input-field min-w-0 flex-1" /><Button type="submit" size="sm" disabled={checklistSaving} aria-label="Save checklist item"><Save size={14} /></Button><Button type="button" size="sm" variant="secondary" onClick={() => setChecklistEditor(null)} aria-label="Cancel edit"><X size={14} /></Button></form>
            ) : <div key={task.key} className="flex items-start justify-between gap-2 rounded-md bg-surface-container-low px-2 py-1.5 text-xs"><span className="min-w-0 flex-1">{task.label}</span><div className="flex shrink-0 items-center"><button type="button" onClick={() => setChecklistEditor({ key: task.key, label: task.label })} className="rounded p-1 text-surface-on-variant hover:bg-white" aria-label={`Edit ${task.label}`}><Edit3 size={13} /></button><button type="button" onClick={() => removeChecklistItem(task)} className="rounded p-1 text-error hover:bg-white" aria-label={`Delete ${task.label}`}><Trash2 size={13} /></button></div></div>)}</div></section>)}
          </div>
        </Card>
      )}

      <Card>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display font-bold text-sm">Shift Timeline - Today</h3>
          <p className="text-[10px] text-surface-on-variant">Ring: green on time · amber late/not clocked · purple overtime · blue completed</p>
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {staffMembers.map((staff) => (
            <div key={staff.id} className="rounded-xl border border-outline-variant/60 p-3 hover:bg-surface-container-low">
              <div className="flex items-start gap-3">
              <ShiftProgressAvatar staff={staff} currentMinute={tracking.serverMinuteOfDay} currentDate={tracking.serverDate} size={40} />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-sm">{staff.name}</p>
                <p className="text-xs text-surface-on-variant">{staff.role}</p>
              </div>
              <StatusBadge status={staff.status} />
              </div>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-outline-variant/40 pt-3 text-[10px]">
              <p className="text-surface-on-variant"><span className="font-semibold text-surface-on">Clock in:</span> {staff.attendance?.login || staff.clockIn || 'Not recorded'}{staff.attendance?.logout ? ` · Out: ${staff.attendance.logout}` : ''}</p>
              <p className="text-surface-on-variant">Scheduled {staff.attendance?.scheduledStart || (String(staff.shift).toLowerCase().includes('evening') ? staff.eveningStartTime : staff.morningStartTime) || '--'}–{staff.attendance?.scheduledEnd || (isFullDayShift(staff.shift) ? staff.eveningEndTime || staff.morningEndTime : String(staff.shift).toLowerCase().includes('evening') ? staff.eveningEndTime : staff.morningEndTime) || '--'}</p>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 border-t border-outline-variant/40 pt-3 text-center">
                <div><p className="text-sm font-bold">{staff.activity.orders}</p><p className="text-[10px] text-surface-on-variant">Orders</p></div>
                <div><p className="text-sm font-bold">{staff.activity.openTasks}</p><p className="text-[10px] text-surface-on-variant">Open tasks</p></div>
              </div>
              <div className="mt-2 flex justify-end">
              <Button variant="ghost" size="sm" onClick={() => toggleClock(staff)}>
                {staff.status === 'on-clock' ? <LogOut size={14} /> : <LogIn size={14} />}
                {staff.status === 'on-clock' ? 'Clock Out' : 'Clock In'}
              </Button>
              {canManagePeople && <Button variant="ghost" size="sm" onClick={() => removeStaff(staff)} aria-label={`Remove ${staff.name}`}><Trash2 size={14} /></Button>}
              </div>
            </div>
          ))}
        </div>
      </Card>

      <Card className="mt-6">
        <div className="mb-4 flex items-center justify-between">
          <div><h3 className="font-display font-bold text-sm">Attendance log</h3><p className="mt-1 text-xs text-surface-on-variant">Clock-in and clock-out events from the API.</p></div>
          <Clock size={18} className="text-primary" />
        </div>
        <div className="space-y-2 lg:hidden">
          {tracking.attendance.map((entry) => {
            const edit = attendanceEdits[entry.id] || {};
            return <article key={entry.id} className="rounded-lg border border-outline-variant p-3">
              <div className="flex items-start justify-between gap-2"><div className="min-w-0"><h4 className="break-words text-xs font-bold">{entry.staffName}</h4><p className="mt-1 text-[11px]">{entry.date} · <span className="capitalize text-surface-on-variant">{entry.assignedShift || 'Shift'}</span></p></div><p className="shrink-0 text-xs font-semibold">{entry.hours ? `${Number(entry.hours).toFixed(2)} hrs` : '—'}</p></div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <label className="text-[10px] font-semibold">Clock in
                  <p className="my-1 text-[11px] font-normal">{entry.login || 'Not recorded'}</p>
                  <input aria-label={`${entry.staffName} corrected clock-in time`} type="time" disabled={!canManagePeople} value={edit.startTime ?? toTimeInput(entry.login)} onChange={(event) => setAttendanceEdits((current) => ({ ...current, [entry.id]: { ...current[entry.id], startTime: event.target.value } }))} className="input-field w-full" />
                </label>
                <label className="text-[10px] font-semibold">Clock out
                  <p className="my-1 text-[11px] font-normal">{entry.logout || (entry.status === 'active' ? 'In progress' : 'Not recorded')}</p>
                  <input aria-label={`${entry.staffName} corrected clock-out time`} type="time" disabled={!canManagePeople || entry.status === 'active'} value={edit.endTime ?? toTimeInput(entry.logout)} onChange={(event) => setAttendanceEdits((current) => ({ ...current, [entry.id]: { ...current[entry.id], endTime: event.target.value } }))} className="input-field w-full" />
                </label>
              </div>
              <div className="mt-2 flex flex-wrap items-end justify-between gap-2 border-t border-outline-variant pt-2">
                <p className="text-[10px]">{entry.lateMinutes ? <span className="text-error">Late {entry.lateMinutes}m</span> : 'On time'}{entry.overtimeMinutes > 0 && <span className="ml-2 text-primary">OT {entry.overtimeMinutes}m</span>}<span className="mt-0.5 block text-surface-on-variant">Plan {entry.scheduledStart || '-'}–{entry.scheduledEnd || '-'}</span></p>
                {canManagePeople && <Button size="sm" variant="secondary" disabled={entry.status === 'active' || !(edit.endTime ?? toTimeInput(entry.logout))} onClick={() => saveAttendanceEdit(entry)}><Save size={13} />Save</Button>}
              </div>
            </article>;
          })}
          {!tracking.attendance.length && <p className="py-6 text-center text-sm text-surface-on-variant">No attendance events recorded yet.</p>}
        </div>
        <div className="hidden overflow-x-auto lg:block">
          <table className="w-full min-w-[620px] text-left text-xs">
            <thead className="border-b border-outline-variant text-[10px] uppercase tracking-wide text-surface-on-variant"><tr><th className="p-2">Staff</th><th className="p-2">Date / shift</th><th className="p-2">Clock in</th><th className="p-2">Clock out</th><th className="p-2">Hours</th><th className="p-2">Timing</th><th className="p-2">Correction</th></tr></thead>
            <tbody>{tracking.attendance.map((entry) => {
              const edit = attendanceEdits[entry.id] || {};
              return <tr key={entry.id} className="border-b border-outline-variant/40">
                <td className="p-2 font-semibold">{entry.staffName}</td>
                <td className="p-2">{entry.date}<span className="block capitalize text-[10px] text-surface-on-variant">{entry.assignedShift || 'Shift'}</span></td>
                <td className="p-2">
                  <p className="mb-1 whitespace-nowrap font-semibold">{entry.login || 'Not recorded'}</p>
                  <label className="sr-only">{entry.staffName} corrected clock-in time</label>
                  <input type="time" disabled={!canManagePeople} value={edit.startTime ?? toTimeInput(entry.login)} onChange={(event) => setAttendanceEdits((current) => ({ ...current, [entry.id]: { ...current[entry.id], startTime: event.target.value } }))} className="input-field w-28" />
                </td>
                <td className="p-2">
                  <p className="mb-1 whitespace-nowrap font-semibold">{entry.logout || (entry.status === 'active' ? 'In progress' : 'Not recorded')}</p>
                  <label className="sr-only">{entry.staffName} corrected clock-out time</label>
                  <input type="time" disabled={!canManagePeople || entry.status === 'active'} value={edit.endTime ?? toTimeInput(entry.logout)} onChange={(event) => setAttendanceEdits((current) => ({ ...current, [entry.id]: { ...current[entry.id], endTime: event.target.value } }))} className="input-field w-28" />
                </td>
                <td className="p-2">{entry.hours ? Number(entry.hours).toFixed(2) : '-'}</td>
                <td className="p-2 text-[10px]">{entry.lateMinutes ? <span className="block text-error">Late {entry.lateMinutes}m</span> : 'On time'}{entry.overtimeMinutes > 0 && <span className="block text-primary">OT {entry.overtimeMinutes}m</span>}<span className="block text-surface-on-variant">Plan {entry.scheduledStart || '-'}–{entry.scheduledEnd || '-'}</span></td>
                <td className="p-2">{canManagePeople && <Button size="sm" variant="secondary" disabled={entry.status === 'active' || !(edit.endTime ?? toTimeInput(entry.logout))} onClick={() => saveAttendanceEdit(entry)}><Save size={13} />Save</Button>}</td>
              </tr>;
            })}</tbody>
          </table>
          {!tracking.attendance.length && <p className="py-6 text-center text-sm text-surface-on-variant">No attendance events recorded yet.</p>}
        </div>
      </Card>

      <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <h3 className="mb-4 font-display text-sm font-bold">CRM approval queue</h3>
          <div className="space-y-2">
            {approvalQueue.length ? approvalQueue.map((task) => (
              <div key={task.id} className="rounded-lg border border-primary/20 bg-primary/5 p-3 text-xs">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-semibold text-surface-on">{task.title}</p>
                    <p className="mt-1 text-surface-on-variant">{task.staffName} · {task.dueDate || 'No due date'}</p>
                  </div>
                  <span className="rounded-full bg-warning/10 px-2 py-1 text-[10px] font-semibold text-warning">Pending</span>
                </div>
                <div className="mt-3 flex gap-2">
                  <Button size="sm" onClick={() => resolveApprovalTask(task.id, 'approved')}>Approve</Button>
                  <Button variant="secondary" size="sm" onClick={() => resolveApprovalTask(task.id, 'rejected')}>Reject</Button>
                </div>
              </div>
            )) : <p className="text-sm text-surface-on-variant">No CRM campaign actions awaiting approval.</p>}
          </div>
        </Card>
        <Card>
          <h3 className="mb-4 font-display text-sm font-bold">Assigned staff tasks</h3>
          <form onSubmit={addTask} className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1.5fr_auto]"><select required value={taskForm.staffId} onChange={(e) => setTaskForm({ ...taskForm, staffId: e.target.value })} className="rounded-lg border border-outline-variant p-2 text-xs"><option value="">Assign staff</option>{staffMembers.map((staff) => <option key={staff.id} value={staff.id}>{staff.name}</option>)}</select><input required value={taskForm.title} onChange={(e) => setTaskForm({ ...taskForm, title: e.target.value })} placeholder="Task title" className="rounded-lg border border-outline-variant p-2 text-xs" /><Button type="submit" size="sm">Assign</Button></form>
          <div className="space-y-2">{tracking.tasks.filter((task) => task.type !== 'crm_approval').map((task) => <div key={task.id} className="flex items-center justify-between rounded-lg border border-outline-variant/50 px-3 py-2 text-xs"><div><p className="font-semibold">{task.title}</p><p className="text-surface-on-variant">{task.staffName} · {task.dueDate || 'No due date'}</p></div><Button variant="ghost" size="sm" onClick={() => completeTask(task.id)}>Complete</Button></div>)}{!tracking.tasks.filter((task) => task.type !== 'crm_approval').length && <p className="text-sm text-surface-on-variant">No open tasks assigned.</p>}</div>
        </Card>
      </div>
    </div>
  );
}
