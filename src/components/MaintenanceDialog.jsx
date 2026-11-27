import { useRefresh } from '../hooks/usePrometheus'
import MaintenancePanel from './MaintenancePanel'
import Modal from './Modal'

/**
 * One server's maintenance windows, from the Maintenance button on its page.
 * The list also shows the windows of the server's domain, which cover it too;
 * those are changed from the Domains dialog, by an admin.
 */
export default function MaintenanceDialog({ server, canEdit, onClose }) {
  const { at } = useRefresh()
  return (
    <Modal title={`Maintenance · ${server.name}`} titleId="maint-title" className="alert-action-modal maint-modal" onClose={onClose}>
      <div className="modal-body">
        <MaintenancePanel serverId={server.id} scopeName={server.name} canEdit={canEdit} now={at} />
        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Modal>
  )
}
