export const PERMISSIONS = {
  CREATE_CUSTOMER: 'CREATE_CUSTOMER',
  VIEW_CUSTOMERS: 'VIEW_CUSTOMERS',
  VIEW_OWN_CUSTOMERS: 'VIEW_OWN_CUSTOMERS',
  UPDATE_CUSTOMER: 'UPDATE_CUSTOMER',
  UPDATE_CUSTOMER_PHONE: 'UPDATE_CUSTOMER_PHONE',
  DELETE_CUSTOMER: 'DELETE_CUSTOMER',
  MANAGE_PRODUCTS: 'MANAGE_PRODUCTS',
  EDIT_PRODUCT: 'EDIT_PRODUCT',
  MANAGE_INVENTORY: 'MANAGE_INVENTORY',
  EDIT_INVENTORY: 'EDIT_INVENTORY',
  DELETE_INVENTORY: 'DELETE_INVENTORY',
  CREATE_CONTRACT: 'CREATE_CONTRACT',
  VIEW_CONTRACTS: 'VIEW_CONTRACTS',
  VIEW_OWN_CONTRACTS: 'VIEW_OWN_CONTRACTS',
  UPDATE_CONTRACT: 'UPDATE_CONTRACT',
  CANCEL_CONTRACT: 'CANCEL_CONTRACT',
  CANCEL_PENDING_CONTRACT: 'CANCEL_PENDING_CONTRACT',
  WRITE_OFF_CONTRACT: 'WRITE_OFF_CONTRACT',
  DELETE_CONTRACT: 'DELETE_CONTRACT',
  MANAGE_CONTRACTS: 'MANAGE_CONTRACTS',
  RECORD_PAYMENT: 'RECORD_PAYMENT',
  VIEW_PAYMENTS: 'VIEW_PAYMENTS',
  MANAGE_HUBTEL_PAYMENTS: 'MANAGE_HUBTEL_PAYMENTS',
  VIEW_FAILED_PAYMENTS: 'VIEW_FAILED_PAYMENTS',
  RETRY_PAYMENTS: 'RETRY_PAYMENTS',
  VIEW_DAILY_PAYMENTS: 'VIEW_DAILY_PAYMENTS',
  VIEW_DEVICE_CONTROL: 'VIEW_DEVICE_CONTROL',
  MANAGE_DEVICE_CONTROL: 'MANAGE_DEVICE_CONTROL',
  VIEW_DASHBOARD: 'VIEW_DASHBOARD',
  VIEW_REPORTS: 'VIEW_REPORTS',
  EXPORT_REPORTS: 'EXPORT_REPORTS',
  MANAGE_SETTINGS: 'MANAGE_SETTINGS',
  MANAGE_USERS: 'MANAGE_USERS',
  MANAGE_ROLES: 'MANAGE_ROLES',
  MANAGE_PERMISSIONS: 'MANAGE_PERMISSIONS',
  VIEW_AUDIT_LOGS: 'VIEW_AUDIT_LOGS',
  APPROVE_CONTRACT: 'APPROVE_CONTRACT',
  VIEW_CONTRACT_APPROVALS: 'VIEW_CONTRACT_APPROVALS',
  VIEW_AGENT_COMMISSIONS: 'VIEW_AGENT_COMMISSIONS',
  MANAGE_COMMISSION_SETTINGS: 'MANAGE_COMMISSION_SETTINGS',
  MANAGE_AGENT_LEDGER: 'MANAGE_AGENT_LEDGER',
  PAY_AGENT_DEPOSIT: 'PAY_AGENT_DEPOSIT',
  EDIT_CONTRACT_VALUES: 'EDIT_CONTRACT_VALUES',
  NULLIFY_CONTRACT: 'NULLIFY_CONTRACT',
  VIEW_ASSIGNED_CUSTOMERS: 'VIEW_ASSIGNED_CUSTOMERS',
  VIEW_ASSIGNED_CONTRACTS: 'VIEW_ASSIGNED_CONTRACTS',
  VERIFY_CUSTOMER: 'VERIFY_CUSTOMER',
  MANAGE_CONTACT_ATTEMPTS: 'MANAGE_CONTACT_ATTEMPTS',
  SEND_SMS: 'SEND_SMS',
  MANAGE_CSO_ASSIGNMENTS: 'MANAGE_CSO_ASSIGNMENTS',
  MANAGE_CLUSTER_ASSIGNMENTS: 'MANAGE_CLUSTER_ASSIGNMENTS',
  REQUEST_TEMPORARY_UNLOCK: 'REQUEST_TEMPORARY_UNLOCK',
  APPROVE_TEMPORARY_UNLOCK: 'APPROVE_TEMPORARY_UNLOCK',
  VIEW_TEMPORARY_UNLOCKS: 'VIEW_TEMPORARY_UNLOCKS',
  MANAGE_ANNOUNCEMENTS: 'MANAGE_ANNOUNCEMENTS',
  // Given to one person at a time (see userPermissionService), not by role.
  MAKE_RECOVERY_CALLS: 'MAKE_RECOVERY_CALLS',
  SUPERVISE_RECOVERY_CALLS: 'SUPERVISE_RECOVERY_CALLS',
} as const;

export type PermissionName = typeof PERMISSIONS[keyof typeof PERMISSIONS];

export type PermissionCategory =
  | 'Customers'
  | 'Inventory'
  | 'Contracts'
  | 'Payments'
  | 'Reporting'
  | 'Communication'
  | 'Administration';

export type PermissionScope = 'all' | 'own' | 'action';

export interface PermissionDefinition {
  name: PermissionName;
  description: string;
  category: PermissionCategory;
  scope: PermissionScope;
}

export const PERMISSION_DEFINITIONS: PermissionDefinition[] = [
  { name: PERMISSIONS.CREATE_CUSTOMER, description: 'Create new customers', category: 'Customers', scope: 'action' },
  { name: PERMISSIONS.VIEW_CUSTOMERS, description: 'View all customer records', category: 'Customers', scope: 'all' },
  { name: PERMISSIONS.VIEW_OWN_CUSTOMERS, description: 'View only customers created by the signed-in admin', category: 'Customers', scope: 'own' },
  { name: PERMISSIONS.UPDATE_CUSTOMER, description: 'Edit customer information', category: 'Customers', scope: 'action' },
  { name: PERMISSIONS.UPDATE_CUSTOMER_PHONE, description: 'Change a customer phone number (held separately from general customer edits — the phone is the login and the payment identity)', category: 'Customers', scope: 'action' },
  { name: PERMISSIONS.DELETE_CUSTOMER, description: 'Delete customers', category: 'Customers', scope: 'action' },
  { name: PERMISSIONS.MANAGE_PRODUCTS, description: 'Create and manage products', category: 'Inventory', scope: 'action' },
  { name: PERMISSIONS.EDIT_PRODUCT, description: 'Edit product details (name, description, price, category)', category: 'Inventory', scope: 'action' },
  { name: PERMISSIONS.MANAGE_INVENTORY, description: 'Manage inventory items', category: 'Inventory', scope: 'action' },
  { name: PERMISSIONS.EDIT_INVENTORY, description: 'Edit inventory item details (lock status, registered under)', category: 'Inventory', scope: 'action' },
  { name: PERMISSIONS.DELETE_INVENTORY, description: 'Delete inventory items', category: 'Inventory', scope: 'action' },
  { name: PERMISSIONS.CREATE_CONTRACT, description: 'Create hire purchase contracts', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.VIEW_CONTRACTS, description: 'View all contracts', category: 'Contracts', scope: 'all' },
  { name: PERMISSIONS.VIEW_OWN_CONTRACTS, description: 'View only contracts created by the signed-in admin', category: 'Contracts', scope: 'own' },
  { name: PERMISSIONS.UPDATE_CONTRACT, description: 'Update or amend contract terms', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.CANCEL_CONTRACT, description: 'Cancel contracts', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.CANCEL_PENDING_CONTRACT, description: 'Cancel a contract that has not been approved yet', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.WRITE_OFF_CONTRACT, description: 'Write off unrecoverable contracts', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.DELETE_CONTRACT, description: 'Delete contracts', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.MANAGE_CONTRACTS, description: 'Manage contract servicing operations such as direct debit and preapprovals', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.RECORD_PAYMENT, description: 'Record manual payments', category: 'Payments', scope: 'action' },
  { name: PERMISSIONS.VIEW_PAYMENTS, description: 'View payment transactions', category: 'Payments', scope: 'all' },
  { name: PERMISSIONS.MANAGE_HUBTEL_PAYMENTS, description: 'Manage Hubtel payment settings and retry configurations', category: 'Payments', scope: 'action' },
  { name: PERMISSIONS.VIEW_FAILED_PAYMENTS, description: 'View failed payment transactions', category: 'Payments', scope: 'all' },
  { name: PERMISSIONS.RETRY_PAYMENTS, description: 'Retry failed payment transactions', category: 'Payments', scope: 'action' },
  { name: PERMISSIONS.VIEW_DAILY_PAYMENTS, description: 'View daily payments notifications and summary', category: 'Payments', scope: 'all' },
  { name: PERMISSIONS.VIEW_DEVICE_CONTROL, description: 'View financed device control status and command history', category: 'Contracts', scope: 'all' },
  { name: PERMISSIONS.MANAGE_DEVICE_CONTROL, description: 'Enroll, lock, unlock, and sync financed devices through Knox Guard', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.VIEW_DASHBOARD, description: 'View dashboard statistics and personal dashboard summaries', category: 'Reporting', scope: 'all' },
  { name: PERMISSIONS.VIEW_REPORTS, description: 'View reports', category: 'Reporting', scope: 'all' },
  { name: PERMISSIONS.EXPORT_REPORTS, description: 'Export reports to files', category: 'Reporting', scope: 'action' },
  { name: PERMISSIONS.MANAGE_SETTINGS, description: 'Manage system settings, notifications, imports, and operational messaging', category: 'Administration', scope: 'action' },
  { name: PERMISSIONS.MANAGE_USERS, description: 'Manage admin users', category: 'Administration', scope: 'action' },
  { name: PERMISSIONS.MANAGE_ROLES, description: 'Create and manage roles', category: 'Administration', scope: 'action' },
  { name: PERMISSIONS.MANAGE_PERMISSIONS, description: 'Assign permissions to roles', category: 'Administration', scope: 'action' },
  { name: PERMISSIONS.VIEW_AUDIT_LOGS, description: 'View system audit trail', category: 'Administration', scope: 'all' },
  { name: PERMISSIONS.APPROVE_CONTRACT, description: 'Approve or request revision for contracts pending approval', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.VIEW_CONTRACT_APPROVALS, description: 'View contracts pending approval', category: 'Contracts', scope: 'all' },
  { name: PERMISSIONS.VIEW_AGENT_COMMISSIONS, description: 'View own commission and deposit ledger', category: 'Payments', scope: 'own' },
  { name: PERMISSIONS.MANAGE_COMMISSION_SETTINGS, description: 'Configure agent commission settings', category: 'Administration', scope: 'action' },
  { name: PERMISSIONS.MANAGE_AGENT_LEDGER, description: 'View all agents deposit and commission ledgers', category: 'Payments', scope: 'all' },
  { name: PERMISSIONS.PAY_AGENT_DEPOSIT, description: 'Remit agent deposit collection to company via mobile money', category: 'Payments', scope: 'action' },
  { name: PERMISSIONS.EDIT_CONTRACT_VALUES, description: 'Edit locked financial fields on a contract — total price, deposit amount, total installments, and start date', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.NULLIFY_CONTRACT, description: 'Nullify a contract — permanently delete all transactions, payments, and related records and free the device', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.VIEW_ASSIGNED_CUSTOMERS, description: 'View customers registered by assigned agents', category: 'Customers', scope: 'own' },
  { name: PERMISSIONS.VIEW_ASSIGNED_CONTRACTS, description: 'View contracts created by assigned agents', category: 'Contracts', scope: 'own' },
  { name: PERMISSIONS.VERIFY_CUSTOMER, description: 'Welcome / activation calls: call new customers, verify and approve the contracts of agents assigned to you', category: 'Customers', scope: 'action' },
  { name: PERMISSIONS.MANAGE_CONTACT_ATTEMPTS, description: 'Log and view customer call attempts', category: 'Customers', scope: 'action' },
  { name: PERMISSIONS.SEND_SMS, description: 'Send SMS messages to customers', category: 'Communication', scope: 'action' },
  { name: PERMISSIONS.MANAGE_CSO_ASSIGNMENTS, description: 'Assign agents for welcome calls, and share out customer service calls', category: 'Administration', scope: 'action' },
  { name: PERMISSIONS.MANAGE_CLUSTER_ASSIGNMENTS, description: 'Assign agents to cluster agents who supervise them', category: 'Administration', scope: 'action' },
  { name: PERMISSIONS.REQUEST_TEMPORARY_UNLOCK, description: 'Request a temporary unlock for an overdue customer of a supervised agent', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.APPROVE_TEMPORARY_UNLOCK, description: 'Approve or reject temporary unlock requests', category: 'Contracts', scope: 'action' },
  { name: PERMISSIONS.VIEW_TEMPORARY_UNLOCKS, description: 'View temporary unlock requests and their outcomes', category: 'Contracts', scope: 'all' },
  { name: PERMISSIONS.MANAGE_ANNOUNCEMENTS, description: 'Post and manage staff announcements shown to agents and CSOs on login', category: 'Administration', scope: 'action' },
  { name: PERMISSIONS.MAKE_RECOVERY_CALLS, description: 'Recovery calls: get an equal share of each morning\u2019s recovery and reminder calls, as customer service do', category: 'Customers', scope: 'action' },
  { name: PERMISSIONS.SUPERVISE_RECOVERY_CALLS, description: 'Recovery calls supervisor: see every caller\u2019s calls and the calls they log, and move calls between callers', category: 'Customers', scope: 'action' },
];

// Who may reach a customer endpoint at all. What they actually see is decided
// by scopeService, so the assigned-scope permission belongs here too.
export const CUSTOMER_ACCESS_PERMISSIONS = [
  PERMISSIONS.VIEW_CUSTOMERS,
  PERMISSIONS.VIEW_ASSIGNED_CUSTOMERS,
  PERMISSIONS.VIEW_OWN_CUSTOMERS,
] as const;

export const CONTRACT_ACCESS_PERMISSIONS = [
  PERMISSIONS.VIEW_CONTRACTS,
  PERMISSIONS.VIEW_ASSIGNED_CONTRACTS,
  PERMISSIONS.VIEW_OWN_CONTRACTS,
] as const;

export const CONTRACT_APPROVAL_ACCESS_PERMISSIONS = [
  PERMISSIONS.VIEW_CONTRACT_APPROVALS,
  PERMISSIONS.APPROVE_CONTRACT,
  // A welcome-call person reviews and approves their agents' contracts.
  PERMISSIONS.VERIFY_CUSTOMER,
] as const;

export const DASHBOARD_ACCESS_PERMISSIONS = [
  PERMISSIONS.VIEW_DASHBOARD,
  PERMISSIONS.VIEW_REPORTS,
  PERMISSIONS.VIEW_CONTRACTS,
  PERMISSIONS.VIEW_OWN_CONTRACTS,
] as const;

export const DAILY_PAYMENTS_ACCESS_PERMISSIONS = [
  PERMISSIONS.VIEW_DAILY_PAYMENTS,
  PERMISSIONS.VIEW_PAYMENTS,
  PERMISSIONS.VIEW_REPORTS,
] as const;

export const TEMPORARY_UNLOCK_ACCESS_PERMISSIONS = [
  PERMISSIONS.VIEW_TEMPORARY_UNLOCKS,
  PERMISSIONS.APPROVE_TEMPORARY_UNLOCK,
  PERMISSIONS.REQUEST_TEMPORARY_UNLOCK,
] as const;

export const ROLE_DIRECTORY_ACCESS_PERMISSIONS = [
  PERMISSIONS.MANAGE_ROLES,
  PERMISSIONS.MANAGE_USERS,
] as const;

export function hasPermission(userPermissions: readonly string[] | undefined, permission: PermissionName): boolean {
  return userPermissions?.includes(permission) ?? false;
}

export function hasAnyPermission(
  userPermissions: readonly string[] | undefined,
  permissions: readonly PermissionName[]
): boolean {
  return permissions.some((permission) => hasPermission(userPermissions, permission));
}

export function hasAllPermissions(
  userPermissions: readonly string[] | undefined,
  permissions: readonly PermissionName[]
): boolean {
  return permissions.every((permission) => hasPermission(userPermissions, permission));
}

export function toPermissionNames(userPermissions: readonly string[]): PermissionName[] {
  return userPermissions as PermissionName[];
}
