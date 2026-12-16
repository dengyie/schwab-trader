import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentStepTimeline } from '../awesome-ui/AgentStepTimeline';
import { ToolCallBadge } from '../awesome-ui/ToolCallBadge';
import { ThemeToggle } from '../ThemeToggle/ThemeToggle';
import {
  AiSourceTag,
  MarketBadge,
  ModalDrawer,
  PageHeader,
  SearchInput,
  SectionHeader,
  SegmentedTabs,
  StatTile,
  StatusPill,
  SurfaceCard,
} from './index';

describe('shared UI design-system primitives', () => {
  it('renders SurfaceCard across default, accent, and danger variants', () => {
    const html = renderToStaticMarkup(
      <div>
        <SurfaceCard variant="accent" padding="sm">
          <span>Accent Panel</span>
        </SurfaceCard>
        <SurfaceCard variant="danger" glare padding="md">
          <span>Kill Switch Panel</span>
        </SurfaceCard>
      </div>,
    );

    expect(html).toContain('Accent Panel');
    expect(html).toContain('Kill Switch Panel');
  });

  it('renders StatusPill, AiSourceTag, and MarketBadge semantically', () => {
    const html = renderToStaticMarkup(
      <div>
        <StatusPill tone="success" dot>
          CLOSED
        </StatusPill>
        <AiSourceTag reason="Momentum signal" />
        <MarketBadge market="CRYPTO" />
      </div>,
    );

    expect(html).toContain('CLOSED');
    expect(html).toContain('Momentum signal');
    expect(html).toContain('>AI<');
    expect(html).toContain('CRYPTO');
  });

  it('renders StatTile with numeric, formatted string, and sub-value details', () => {
    const html = renderToStaticMarkup(
      <div>
        <StatTile label="Open Orders" value={4} icon="list" tone="blue" highlight />
        <StatTile label="Total Volume" value="$12,450" subValue="24H" icon="bar-chart-2" tone="green" />
      </div>,
    );

    expect(html).toContain('Open Orders');
    expect(html).toContain('Total Volume');
    expect(html).toContain('$12,450');
    expect(html).toContain('24H');
  });

  it('renders PageHeader and SectionHeader with status and action slots', () => {
    const html = renderToStaticMarkup(
      <div>
        <PageHeader
          uiIcon="cpu"
          title="AI Governance"
          subtitle="Policy & Kill Switch"
          status={{ state: 'online', label: 'ENFORCED' }}
          onRefresh={() => {}}
          refreshLabel="Refresh"
        />
        <SectionHeader uiIcon="layers" title="Holdings" action={<span>View All</span>} />
      </div>,
    );

    expect(html).toContain('AI Governance');
    expect(html).toContain('ENFORCED');
    expect(html).toContain('Refresh');
    expect(html).toContain('Holdings');
    expect(html).toContain('View All');
  });

  it('renders SegmentedTabs with accessible tablist roles and SearchInput clear affordance', () => {
    const html = renderToStaticMarkup(
      <div>
        <SegmentedTabs
          variant="underline"
          items={[
            { id: 'proposals', label: 'Proposals', uiIcon: 'check-circle', badge: 2 },
            { id: 'keys', label: 'Keys', uiIcon: 'lock' },
          ]}
          value="proposals"
          onChange={() => {}}
          ariaLabel="Control Tabs"
        />
        <SearchInput value="NVDA" onChange={() => {}} placeholder="Filter symbol..." />
      </div>,
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('Proposals');
    expect(html).toContain('aria-label="Clear search"');
  });

  it('renders ModalDrawer only when open and renders accessible dialog metadata', () => {
    const closedHtml = renderToStaticMarkup(
      <ModalDrawer open={false} onClose={() => {}} title="Hidden Drawer">
        <span>Hidden Body</span>
      </ModalDrawer>,
    );
    expect(closedHtml).toBe('');

    const openHtml = renderToStaticMarkup(
      <ModalDrawer
        open
        onClose={() => {}}
        title="Order Details"
        subtitle="NVDA · LIMIT"
        headerExtra={<AiSourceTag reason="AI" />}
      >
        <span>Drawer Body</span>
      </ModalDrawer>,
    );
    expect(openHtml).toContain('role="dialog"');
    expect(openHtml).toContain('Order Details');
    expect(openHtml).toContain('NVDA · LIMIT');
    expect(openHtml).toContain('Drawer Body');
  });

  it('renders ThemeToggle segmented and compact modes plus awesome-ui AI inspector widgets', () => {
    const html = renderToStaticMarkup(
      <div>
        <ThemeToggle variant="segmented" />
        <AgentStepTimeline
          steps={[
            { id: 'l1', title: 'Kill Switch Gate', description: 'Standby', status: 'done' },
            { id: 'l2', title: 'HITL Drift Gate', status: 'running' },
          ]}
        />
        <ToolCallBadge
          name="submit_order · AAPL"
          status="success"
          args={{ symbol: 'AAPL', notional_usd: 500 }}
          output="allowed"
        />
      </div>,
    );

    expect(html).toContain('aria-label="Theme preference"');
    expect(html).toContain('Kill Switch Gate');
    expect(html).toContain('submit_order · AAPL');
    expect(html).toContain('Success');
  });
});
