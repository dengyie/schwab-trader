
import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useTradingStore } from '../../store/tradingStore';
import { useI18n } from '../../i18n';
import { toast } from '../Toast';
import type { PaperOrder } from '../../types/trading';
import styles from './OpenOrders.module.css';

function OrderRow({ order }: { order: PaperOrder }) {
  const { t } = useI18n();
  const cancelOrder = useTradingStore((state) => state.cancelOrder);
  
  const canCancel = ['pending', 'open', 'partial'].includes(order.status);
  const isBuy = order.side === 'buy';
  const filledPercent = parseFloat(order.quantity) > 0 
    ? (parseFloat(order.filledQty) / parseFloat(order.quantity)) * 100 
    : 0;

  const [cancelling, setCancelling] = useState(false);

  const handleCancel = async () => {
    // Result-driven toast: the optimistic "cancelled" fired before the
    // async cancel resolved, so a failure surfaced a second, contradictory
    // toast (2026-11-16 review).
    if (cancelling) return;
    setCancelling(true);
    const ok = await cancelOrder(order.clientOrderId);
    setCancelling(false);
    if (ok) toast.info(t.toast.orderCancelled);
  };

  const getStatusText = (status: string) => {
    switch (status) {
      case 'pending': return 'Pending';
      case 'submitted': return 'Submitted';
      case 'open': return 'Open';
      case 'partial': return 'Partial';
      case 'filled': return 'Filled';
      case 'cancelled': return 'Cancelled';
      case 'rejected': return 'Rejected';
      default: return status;
    }
  };

  return (
    <tr className={`${styles[order.status] || ''}`}>
      <td>
        <div className={styles.sideCell}>
          <span className={`${styles.sideBadge} ${isBuy ? styles.buy : styles.sell}`}>
            {isBuy ? 'B' : 'S'}
          </span>
          <span className={styles.typeBadge}>
            {order.type === 'limit' ? 'LMT' : order.type === 'market' ? 'MKT' : order.type === 'stop_limit' ? 'STP-L' : order.type === 'trailing_stop' ? 'TRL' : 'STP'}
          </span>
        </div>
      </td>
      <td>
        <span className={styles.symbol}>{order.symbol.replace(/-(USD|USDT|USDC)$/i, '').replace('/USD', '').replace('USDT', '')}</span>
        {order.source === 'ai' && (
          <span
            title={order.aiReason || 'AI Agent'}
            style={{
              marginLeft: 4,
              padding: '1px 4px',
              borderRadius: 4,
              fontSize: 9,
              fontWeight: 700,
              background: 'rgba(139, 92, 246, 0.16)',
              color: '#8b5cf6',
            }}
          >
            AI
          </span>
        )}
      </td>
      <td className={styles.numericCell}>
        {(() => {
          if (!order.price) return '—';
          const n = parseFloat(order.price);
          if (!Number.isFinite(n)) return '—';
          return n < 0.01 ? n.toFixed(6) : n < 1 ? n.toFixed(4) : n.toFixed(2);
        })()}
      </td>
      <td className={styles.numericCell}>
        {(() => {
          const q = parseFloat(order.quantity);
          if (!Number.isFinite(q)) return '—';
          return q % 1 === 0 ? q.toFixed(0) : Number(q.toFixed(6)).toString();
        })()}
      </td>
      <td className={styles.statusCell}>
        <span className={`${styles.statusBadge} ${styles[`status_${order.status}`]}`}>
          {getStatusText(order.status)}
        </span>
        {order.status === 'partial' && (
          <div className={styles.filledBar}>
            <div 
              className={`${styles.filledBarInner} ${isBuy ? styles.buy : styles.sell}`}
              style={{ width: `${filledPercent}%` }}
            />
          </div>
        )}
      </td>
      <td style={{ textAlign: 'right' }}>
        {canCancel && (
          <button className={styles.cancelBtn} onClick={handleCancel} disabled={cancelling}>
            Cancel
          </button>
        )}
      </td>
    </tr>
  );
}

export function OpenOrders() {
  const { t } = useI18n();
  const orders = useTradingStore(useShallow((state) => state.getOpenOrders()));

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <span className={styles.headerTitle}>
          {t.openOrders.title}
          <span className={styles.orderCount}>({orders.length})</span>
        </span>
      </div>
      
      <div className={styles.body}>
        {orders.length === 0 ? (
          <div className={styles.empty}>{t.openOrders.noOrders}</div>
        ) : (
          <table className={styles.table}>
            <thead className={styles.tableHead}>
              <tr>
                <th>Side</th>
                <th>Symbol</th>
                <th>Price</th>
                <th>Amount</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody className={styles.tableBody}>
              {orders.map((order) => (
                <OrderRow key={order.clientOrderId} order={order} />
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
