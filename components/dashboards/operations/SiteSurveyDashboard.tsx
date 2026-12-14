'use client';

import React, { useState, useMemo, useRef } from 'react';
import { SiteSurveyLog, ProspectStatus } from "../../../types";
import { useData } from "../../../contexts/DataContext";
import { deleteRecord, readRecordById, updateRecord } from "../../../services/api";
import { PROSPECT_STATUSES, surveyProspects } from "../../../utils/siteSurvey";
import VisitsView from "./site-survey/VisitsView";
import StatusSelect from "./site-survey/StatusSelect";
import DataTable, { ColumnDef, CellWrapStyle } from "../../common/DataTable";
import { parseDate } from "../../../utils/time";
import { Table, CalendarDays, MapPin, Clock, Pencil, Trash2, Plus, Map as MapIcon, Columns2, Building2 } from 'lucide-react';
import ViewToggle from "../../common/ViewToggle";
import AgendaView, { AgendaItem } from "../views/AgendaView";
import { DataTableColumnToggle } from "../../common/DataTableColumnToggle";
import { localStorageGet, localStorageSet } from '../../../utils/storage';
import { PermissionGate } from '../../common/PermissionGate';
import { usePermissions } from '../../../hooks/usePermissions';
import RowActionMenuItems from '../../common/RowActionMenuItems';
import { useWindowManager } from '../../../contexts/WindowManagerContext';
import { useToast } from '../../../contexts/ToastContext';
import SiteSurveyWindowContent from '../../windows/content/SiteSurveyWindowContent';
import ConfirmationModal from '../../modals/ConfirmationModal';
import DashboardHeader from '../../common/DashboardHeader';
import SearchInput from '../../common/SearchInput';
import CellWrapToggle from '../../common/CellWrapToggle';
import StatusFilterBar from '../../common/StatusFilterBar';
import ErrorState from '../../common/ErrorState';
import { IconButton } from '../../ui/icon-button';
import { Button } from '../../ui/button';
import { useDebouncedValue } from '../../../hooks/useDebouncedValue';

interface SiteSurveyDashboardProps {
  initialFilter?: string;
}

type ViewMode = 'visits' | 'companies' | 'table' | 'agenda';

const VIEW_OPTIONS: { id: ViewMode; label: string; icon: React.ReactNode }[] = [
  { id: 'visits', label: 'Visits', icon: <Columns2 /> },
  { id: 'companies', label: 'Companies', icon: <Building2 /> },
  { id: 'table', label: 'Table', icon: <Table /> },
  { id: 'agenda', label: 'Agenda', icon: <CalendarDays /> },
];

// v2: the columns changed when the company list moved out of Remark.
const SITE_SURVEY_COLUMNS_VISIBILITY_KEY = 'limperial-site-survey-columns-visibility-v2';
const HIDDEN_BY_DEFAULT = new Set(['Remark']);

/** One company on one visit — the row shape of the Companies view (and its Excel export). */
interface CompanyRow {
  key: string;
  Company: string;
  Status: ProspectStatus;
  Area: string;
  Visited: string;
  'Responsible By': string;
  Note: string;
  siteId: string;
  index: number;
}

/** One visit — the row shape of the Table view. */
type VisitRow = SiteSurveyLog & { Companies: number; 'Awaiting follow-up': number };

const isoDay = (value: string) => {
  const d = parseDate(value);
  return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';
};

const showDay = (value: string) => {
  const d = parseDate(value);
  return d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'N/A';
};

const SiteSurveyDashboard: React.FC<SiteSurveyDashboardProps> = ({ initialFilter }) => {
  const { siteSurveys: surveyData, setSiteSurveys, loading, error } = useData();
  const [searchQuery, setSearchQuery] = useState(initialFilter || '');
  const debouncedSearch = useDebouncedValue(searchQuery);
  const [viewMode, setViewMode] = useState<ViewMode>('visits');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [companyStatus, setCompanyStatus] = useState<string | null>(null);
  const statusQueue = useRef(new Map<string, Promise<void>>());
  const [cellWrapStyle, setCellWrapStyle] = useState<CellWrapStyle>('wrap');
  const { openWindow } = useWindowManager();
  const { addToast } = useToast();
  const { can } = usePermissions();
  const [surveyToDelete, setSurveyToDelete] = useState<SiteSurveyLog | null>(null);

  const openSurveyWindow = (siteId: string | null) => {
    const id = `site-survey-${siteId ?? 'new'}`;
    openWindow({
      id,
      title: siteId ? `Survey: ${siteId}` : 'New Site Survey',
      content: <SiteSurveyWindowContent windowId={id} siteId={siteId} />,
      draggable: true,
      initialWidth: 900,
      initialHeight: 750,
      minWidth: 600,
      minHeight: 500,
    });
  };

  const handleOpenNewSurvey = () => openSurveyWindow(null);
  const handleViewSurvey = (siteId: string | undefined) => {
    setSelectedId(siteId || null);
    setViewMode('visits');
  };
  const handleEditSurvey = (survey: SiteSurveyLog) => openSurveyWindow(survey['Site ID'] || null);
  const handleDeleteRequest = (survey: SiteSurveyLog) => setSurveyToDelete(survey);
  const handleConfirmDelete = async () => {
    if (!surveyToDelete?.['Site ID']) return;
    const id = surveyToDelete['Site ID'];
    const originalSurveys = surveyData ? [...surveyData] : [];
    setSiteSurveys(cur => cur ? cur.filter(s => s['Site ID'] !== id) : null);
    setSurveyToDelete(null);
    try {
      await deleteRecord('Site_Survey_Logs', id);
      addToast('Survey deleted!', 'success');
    } catch (err: any) {
      addToast(`Failed to delete: ${err.message}`, 'error');
      setSiteSurveys(originalSurveys);
    }
  };

  const filteredData = useMemo(() => {
    const all = surveyData ?? [];
    const query = debouncedSearch.trim().toLowerCase();
    if (!query) return all;

    return all.filter(item =>
      [item.Location, item['Responsible By'], item.Remark, item['Site ID'], item['Next Action (If Any)'],
        ...surveyProspects(item).map(p => `${p.name} ${p.note}`)]
        .some(value => String(value ?? '').toLowerCase().includes(query))
    );
  }, [surveyData, debouncedSearch]);

  // Every company on every visit. A search matches the company itself (or its area),
  // not merely "some company in the same survey".
  const companyRows = useMemo<CompanyRow[]>(() => {
    const query = debouncedSearch.trim().toLowerCase();
    return (surveyData ?? []).flatMap(survey =>
      surveyProspects(survey)
        .map((p, index) => ({
          key: `${survey['Site ID']}-${index}`,
          Company: p.name,
          Status: p.status,
          Area: survey.Location,
          Visited: isoDay(survey.Date),
          'Responsible By': survey['Responsible By'],
          Note: p.note,
          siteId: survey['Site ID'] || '',
          index,
        }))
        .filter(r => !query || [r.Company, r.Note, r.Area, r['Responsible By']].some(v => String(v ?? '').toLowerCase().includes(query)))
    );
  }, [surveyData, debouncedSearch]);

  const shownCompanyRows = useMemo(
    () => (companyStatus ? companyRows.filter(r => r.Status === companyStatus) : companyRows),
    [companyRows, companyStatus],
  );

  const visitRows = useMemo<VisitRow[]>(() => filteredData.map(s => {
    const list = surveyProspects(s);
    return { ...s, Companies: list.length, 'Awaiting follow-up': list.filter(p => p.status === 'New').length };
  }), [filteredData]);

  const stats = useMemo(() => {
    const all = surveyData ?? [];
    const now = new Date();
    const thisMonth = all.filter(s => {
      const d = parseDate(s.Date);
      return d && d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
    }).length;
    const prospects = all.flatMap(surveyProspects);
    return {
      visits: all.length,
      thisMonth,
      companies: prospects.length,
      awaiting: prospects.filter(p => p.status === 'New').length,
      interested: prospects.filter(p => p.status === 'Interested').length,
    };
  }, [surveyData]);

  // Status changes are written against a fresh read of the row (never the cached copy) and
  // queued per survey, so two quick changes cannot overwrite each other.
  const handleStatusChange = (siteId: string, index: number, name: string, status: ProspectStatus) => {
    const withStatus = (survey: SiteSurveyLog) => {
      const list = surveyProspects(survey);
      const at = list[index]?.name === name ? index : list.findIndex(p => p.name === name);
      if (at < 0) return null;
      list[at] = { ...list[at], status };
      return list;
    };
    const replace = (row: (s: SiteSurveyLog) => SiteSurveyLog) =>
      setSiteSurveys(cur => cur ? cur.map(s => s['Site ID'] === siteId ? row(s) : s) : cur);

    replace(s => ({ ...s, Prospects: withStatus(s) ?? s.Prospects }));

    const run = async () => {
      try {
        const fresh = await readRecordById('Site_Survey_Logs', siteId) as SiteSurveyLog;
        const list = withStatus(fresh);
        if (!list) {
          replace(() => fresh);
          addToast(`"${name}" is no longer on this survey — the list has been reloaded.`, 'error');
          return;
        }
        const saved = await updateRecord('Site_Survey_Logs', siteId, { Prospects: list }) as SiteSurveyLog;
        replace(() => saved);
      } catch (err: any) {
        addToast(`Status not saved: ${err.message}`, 'error');
        try {
          const fresh = await readRecordById('Site_Survey_Logs', siteId) as SiteSurveyLog;
          replace(() => fresh);
        } catch { /* offline: the next refresh restores the true value */ }
      }
    };
    statusQueue.current.set(siteId, (statusQueue.current.get(siteId) ?? Promise.resolve()).then(run));
  };

  const agendaItems = useMemo<AgendaItem<SiteSurveyLog>[]>(() => {
    return filteredData.map(survey => ({
      id: survey['Site ID'] || `survey-${Math.random()}`,
      date: parseDate(survey.Date),
      title: survey.Location,
      data: survey
    }));
  }, [filteredData]);


  const allColumns = useMemo<ColumnDef<VisitRow>[]>(() => [
    {
      accessorKey: 'Date',
      header: 'Date',
      isSortable: true,
      cell: value => <span className="whitespace-nowrap">{showDay(value as string)}</span>
    },
    {
      accessorKey: 'Location',
      header: 'Location',
      isSortable: true,
      cell: value => <span className="font-semibold text-sm text-foreground">{value as string}</span>
    },
    { accessorKey: 'Responsible By', header: 'Responsible By', isSortable: true },
    { accessorKey: 'Start Time', header: 'Start Time', isSortable: true },
    { accessorKey: 'End Time', header: 'End Time', isSortable: true },
    { accessorKey: 'Companies', header: 'Companies', isSortable: true },
    { accessorKey: 'Awaiting follow-up', header: 'Awaiting follow-up', isSortable: true },
    { accessorKey: 'Next Action (If Any)', header: 'Next Action', isSortable: false },
    {
      accessorKey: 'Remark',
      header: 'Remark',
      isSortable: false,
      cell: value => <p className="whitespace-pre-line text-sm text-muted-foreground">{value as string}</p>
    },
    { accessorKey: 'Site ID', header: 'Site ID', isSortable: true },
  ], []);

  const companyColumns = useMemo<ColumnDef<CompanyRow>[]>(() => [
    {
      accessorKey: 'Company',
      header: 'Company',
      isSortable: true,
      cell: value => <span className="font-semibold text-sm text-foreground">{value as string}</span>
    },
    {
      accessorKey: 'Status',
      header: 'Status',
      isSortable: true,
      cell: (value, row) => (
        <StatusSelect
          label={`Status for ${row.Company}`}
          value={value as ProspectStatus}
          readOnly={!can('site_surveys', 'edit')}
          onChange={status => handleStatusChange(row.siteId, row.index, row.Company, status)}
        />
      )
    },
    { accessorKey: 'Area', header: 'Area', isSortable: true },
    {
      accessorKey: 'Visited',
      header: 'Visited',
      isSortable: true,
      cell: value => <span className="whitespace-nowrap">{showDay(value as string)}</span>
    },
    { accessorKey: 'Responsible By', header: 'Responsible By', isSortable: true },
    { accessorKey: 'Note', header: 'Note', isSortable: false },
  ], [can]);

  const [visibleColumns, setVisibleColumns] = useState<Set<string>>(() => {
    try {
      const saved = localStorageGet(SITE_SURVEY_COLUMNS_VISIBILITY_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
          return new Set(parsed);
        }
      }
    } catch (e) {
      console.error("Failed to load visible columns from storage", e);
    }
    return new Set(allColumns.map(c => c.accessorKey as string).filter(k => k && !HIDDEN_BY_DEFAULT.has(k)));
  });

  const handleColumnToggle = (columnKey: string) => {
    setVisibleColumns(prev => {
      const newSet = new Set(prev);
      if (newSet.has(columnKey)) {
        if (newSet.size > 1) { // Prevent hiding the last column
          newSet.delete(columnKey);
        }
      } else {
        newSet.add(columnKey);
      }
      try {
        localStorageSet(SITE_SURVEY_COLUMNS_VISIBILITY_KEY, JSON.stringify(Array.from(newSet)));
      } catch (e) {
        console.error("Failed to save visible columns to storage", e);
      }
      return newSet;
    });
  };

  const displayedColumns = useMemo(() => {
    return allColumns.filter(c => c.accessorKey && visibleColumns.has(c.accessorKey as string));
  }, [allColumns, visibleColumns]);


  if (error) {
    return <ErrorState title="Could not load site survey logs" message={error} />;
  }

  const renderAgendaCard = (survey: SiteSurveyLog) => (
    <>
      <div className="mt-3 flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
        <div className="flex items-center gap-2">
          <MapPin className="w-4 h-4 text-muted-foreground/50" />
          <span className="font-medium">{survey.Location}</span>
        </div>
        <div className="flex items-center gap-2">
          <Clock className="w-4 h-4 text-muted-foreground/50" />
          <span>{survey['Start Time']} - {survey['End Time']}</span>
        </div>
      </div>
    </>
  );



  const statTiles: { label: string; value: number; hint?: string; onClick: () => void }[] = [
    { label: 'Visits', value: stats.visits, hint: `${stats.thisMonth} this month`, onClick: () => setViewMode('visits') },
    { label: 'Companies found', value: stats.companies, onClick: () => { setCompanyStatus(null); setViewMode('companies'); } },
    { label: 'Awaiting follow-up', value: stats.awaiting, onClick: () => { setCompanyStatus('New'); setViewMode('companies'); } },
    { label: 'Interested', value: stats.interested, onClick: () => { setCompanyStatus('Interested'); setViewMode('companies'); } },
  ];

  return (
    <div className="h-full flex flex-col">
      <DashboardHeader title="Site Surveys" icon={<MapIcon />}>
        <SearchInput
          id="survey-search"
          value={searchQuery}
          onValueChange={setSearchQuery}
          placeholder="Search area or company..."
          label="Search surveys"
          // Shares the row on a phone, so the view switcher and New stay on screen.
          containerClassName="w-24 flex-1 lg:w-64 lg:flex-none"
        />

        <ViewToggle<ViewMode> views={VIEW_OPTIONS} activeView={viewMode} onViewChange={setViewMode} />

        {viewMode === 'table' && (
          <>
            <CellWrapToggle value={cellWrapStyle} onChange={setCellWrapStyle} />

            <DataTableColumnToggle
              allColumns={allColumns}
              visibleColumns={visibleColumns}
              onColumnToggle={handleColumnToggle}
            />
          </>
        )}

        <PermissionGate module="site_surveys" action="create">
          <Button onClick={handleOpenNewSurvey} aria-label="New site survey">
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">New</span>
          </Button>
        </PermissionGate>
      </DashboardHeader>

      {/* On a phone an open visit gets the whole screen. */}
      <div className={`flex-shrink-0 grid-cols-2 gap-2 px-4 pt-4 sm:grid-cols-4 ${viewMode === 'visits' && selectedId ? 'hidden lg:grid' : 'grid'}`}>
        {statTiles.map(tile => (
          <button
            key={tile.label}
            type="button"
            onClick={tile.onClick}
            className="rounded-lg border border-border bg-card px-3 py-2 text-left transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="block text-xl font-bold tabular-nums text-foreground">{tile.value}</span>
            <span className="block text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{tile.label}</span>
            {tile.hint && <span className="block text-[11px] text-muted-foreground">{tile.hint}</span>}
          </button>
        ))}
      </div>

      <div className="flex-1 min-h-0 overflow-hidden p-4">
        {viewMode === 'visits' ? (
          <VisitsView
            surveys={filteredData}
            loading={!!loading}
            selectedId={selectedId}
            onSelect={setSelectedId}
            onEdit={can('site_surveys', 'edit') ? handleEditSurvey : undefined}
            onDelete={can('site_surveys', 'delete') ? handleDeleteRequest : undefined}
            canChangeStatus={can('site_surveys', 'edit')}
            onStatusChange={handleStatusChange}
          />
        ) : viewMode === 'companies' ? (
          <div className="h-full">
            <DataTable
              tableId="site-survey-companies"
              data={shownCompanyRows}
              columns={companyColumns}
              loading={loading}
              onRowClick={row => handleViewSurvey(row.siteId)}
              getRowId={row => row.key}
              initialSort={{ key: 'Visited', direction: 'descending' }}
              mobilePrimaryColumns={['Company', 'Status', 'Area']}
              cellWrapStyle="wrap"
              emptyState={{
                title: 'No companies here',
                description: 'Companies recorded on a site visit appear in this list.',
              }}
            />
          </div>
        ) : viewMode === 'table' ? (
          <div className="h-full">
            <DataTable
              tableId="site-survey-table"
              data={visitRows}
              columns={displayedColumns}
              loading={loading}
              onRowClick={row => handleViewSurvey(row['Site ID'])}
              initialSort={{ key: 'Date', direction: 'descending' }}
              mobilePrimaryColumns={['Date', 'Location', 'Responsible By']}
              cellWrapStyle={cellWrapStyle}
              emptyState={{
                title: 'No site surveys yet',
                description: 'Site visits you log will appear here.',
              }}
              renderRowActions={(row) => (
                <div className="flex items-center gap-1">
                  <PermissionGate module="site_surveys" action="edit">
                    <IconButton
                      label="Edit survey"
                      tone="primary"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleEditSurvey(row);
                      }}
                    >
                      <Pencil size={15} aria-hidden="true" />
                    </IconButton>
                  </PermissionGate>
                  <PermissionGate module="site_surveys" action="delete">
                    <IconButton
                      label="Delete survey"
                      tone="danger"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteRequest(row);
                      }}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </IconButton>
                  </PermissionGate>
                </div>
              )}
              renderRowContextMenu={(row) => (
                <RowActionMenuItems
                  onOpenWindow={() => openSurveyWindow(row['Site ID'] || null)}
                  onView={() => handleViewSurvey(row['Site ID'])}
                  onEdit={can('site_surveys', 'edit') ? () => handleEditSurvey(row) : undefined}
                  onDelete={can('site_surveys', 'delete') ? () => handleDeleteRequest(row) : undefined}
                />
              )}
            />
          </div>
        ) : (
          <AgendaView<SiteSurveyLog>
            items={agendaItems}
            onItemClick={survey => handleViewSurvey(survey['Site ID'])}
            renderCardContent={renderAgendaCard}
            loading={loading}
          />
        )}
      </div>

      {viewMode === 'companies' && (
        <StatusFilterBar
          options={[
            { value: null, label: 'All companies', count: companyRows.length },
            ...PROSPECT_STATUSES.map(status => ({ value: status, label: status, count: companyRows.filter(r => r.Status === status).length })),
          ]}
          active={companyStatus}
          onChange={setCompanyStatus}
        />
      )}

      <ConfirmationModal
        isOpen={!!surveyToDelete}
        onClose={() => setSurveyToDelete(null)}
        onConfirm={handleConfirmDelete}
        title="Delete Site Survey"
        variant="danger"
      >
        Are you sure you want to delete survey "{surveyToDelete?.['Site ID']}" for "{surveyToDelete?.Location}"? This cannot be undone.
      </ConfirmationModal>
    </div>
  );
};

export default React.memo(SiteSurveyDashboard);
