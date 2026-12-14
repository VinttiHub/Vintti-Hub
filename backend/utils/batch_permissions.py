"""Quién puede borrar un batch o sacar un candidato de un batch (pestaña Candidates
de opportunity-detail).

Es la misma lista que PIPELINE_DELETE_WHITELIST de docs/assets/js/pipeline.js, que
también decide qué basureros se ven en la página: si tocás una, tocá la otra.
"""
from flask import jsonify, request

BATCH_DELETE_ALLOWED_EMAILS = {
    'agostina@vintti.com',
    'agustin@vintti.com',
    'lara@vintti.com',
}


def require_batch_delete_permission():
    """None si quien llama puede borrar; si no, la respuesta 403 para devolver."""
    email = (request.headers.get('X-User-Email') or '').strip().lower()
    if email in BATCH_DELETE_ALLOWED_EMAILS:
        return None
    return jsonify({'error': 'You do not have permission to delete candidates or batches.'}), 403
