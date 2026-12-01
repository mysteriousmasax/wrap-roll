export function settledSalesFilter(alias = '') {
  const prefix = alias || 'orders.';
  const orderId = alias ? `${alias}id` : 'orders.id';
  return `${prefix}status != 'cancelled' AND (
    ${prefix}payment_status IN ('paid', 'completed')
    OR EXISTS (
      SELECT 1 FROM payments settled_payment
      WHERE settled_payment.order_id = ${orderId}
        AND settled_payment.status IN ('paid', 'completed')
    )
  )`;
}
