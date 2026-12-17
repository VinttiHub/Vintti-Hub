from __future__ import annotations

import logging
import os
import re
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, request
from flask_cors import CORS

from admin_access import bootstrap_admin_user_access_table_async
from cv_review_store import bootstrap_cv_review_tables_async
from jd_review_store import bootstrap_jd_review_tables_async
from admin_routes import bp as admin_bp
from ai_candidate_search_routes import bp_candidate_search
from ai_routes import register_ai_routes
from coresignal_routes import bp as coresignal_bp
from interviewing_routes import register_interviewing_routes
from profile_routes import bp as profile_bp, users_bp as profile_users_bp
from offboarding_routes import bp as offboarding_bp
from recruiter_metrics_routes import register_recruiter_metrics_routes
from reminders_routes import bp as reminders_bp
from reset_password import register_password_reset_routes
from send_email_endpoint import register_send_email_route
from utils.services import init_services
from hunter import bp as hunter_bp

from routes.accounts_routes import bp as accounts_bp
from routes.auth_routes import bp as auth_bp
from routes.candidates_routes import bp as candidates_bp
from routes.careers_routes import bp as careers_bp
from routes.applicants_routes import bp as applicants_bp
from routes.metrics_routes import bp as metrics_bp
from routes.opportunity_metrics_routes import bp as opportunity_metrics_bp
from routes.system_routes import bp as system_bp
from routes.tracks_routes import bp as tracks_bp
from routes.users_routes import bp as users_api_bp
from routes.moods_routes import bp as moods_bp
from routes.to_do_routes import bp as to_do_bp
from routes.public_bonus_routes import bp as public_bonus_bp
from routes.public_billing_routes import bp as public_billing_bp
from routes.public_candidate_references_routes import bp as public_candidate_references_bp
from routes.public_reference_feedback_routes import bp as public_reference_feedback_bp
from routes.reference_feedback_ai_routes import bp as reference_feedback_ai_bp
from routes.cv_review_routes import bp as cv_review_bp
from routes.jd_review_routes import bp as jd_review_bp
from routes.resume_tracking_routes import bp as resume_tracking_bp
from routes.google_calendar_routes import bp as google_calendar_bp
from routes.birthday_routes import bp as birthday_bp
from routes.hubspot_routes import bp as hubspot_bp
from routes.turvo_routes import bp as turvo_bp
from routes.dashboards_routes import bp as dashboards_bp
from routes.dashboard_audit_routes import bp as dashboard_audit_bp
from routes.ae_commissions_routes import bp as ae_commissions_bp
from routes.daily_digest_routes import bp as daily_digest_bp
from routes.sales_snapshot_routes import bp as sales_snapshot_bp
from routes.okr_snapshot_routes import bp as okr_snapshot_bp
from routes.sales_ae_sheet_routes import bp as sales_ae_sheet_bp
from routes.am_sheet_routes import bp as am_sheet_bp
from routes.hirex_routes import bp as hirex_bp
from routes.hirex_pipeline_routes import bp as hirex_pipeline_bp
from routes.hirex_ai_routes import bp as hirex_ai_bp
from routes.hirex_scorecards_routes import bp as hirex_scorecards_bp
from routes.hirex_public_routes import bp as hirex_public_bp
from routes.hirex_opportunity_routes import bp as hirex_opp_bp
from routes.hirex_sourcing_routes import bp as hirex_sourcing_bp
from routes.hirex_people_routes import bp as hirex_people_bp
from routes.hirex_chat_routes import bp as hirex_chat_bp
from routes.staffing_routes import bp as staffing_bp
from routes.prospecting_routes import bp as prospecting_bp




def create_app() -> Flask:
    load_dotenv(Path(__file__).resolve().parent / ".env")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
    init_services()

    app = Flask(__name__)

    # Crea admin_user_access sin bloquear el arranque (App Runner paga este boot
    # en cada cold start). Ver admin_access.bootstrap_admin_user_access_table_async.
    bootstrap_admin_user_access_table_async()
    bootstrap_cv_review_tables_async()
    bootstrap_jd_review_tables_async()

    @app.route("/health")
    def health():
        """Ping barato para warm-up y monitoreo: no toca RDS a propósito."""
        return {"status": "ok"}, 200

    register_ai_routes(app)
    register_password_reset_routes(app)
    register_send_email_route(app)
    register_recruiter_metrics_routes(app)
    register_interviewing_routes(app)

    CORS(
        app,
        resources={
            r"/*": {
                "origins": ["https://vinttihub.vintti.com"],
                "supports_credentials": True,
                "methods": ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
                "expose_headers": ["Content-Type"],
            }
        },
    )

    app.register_blueprint(system_bp)
    app.register_blueprint(auth_bp)
    app.register_blueprint(users_api_bp)
    app.register_blueprint(accounts_bp)
    app.register_blueprint(candidates_bp)
    app.register_blueprint(metrics_bp)
    app.register_blueprint(opportunity_metrics_bp)
    app.register_blueprint(moods_bp)
    app.register_blueprint(tracks_bp)
    app.register_blueprint(careers_bp)
    app.register_blueprint(applicants_bp)
    app.register_blueprint(to_do_bp)
    app.register_blueprint(reminders_bp)
    app.register_blueprint(coresignal_bp)
    app.register_blueprint(profile_bp)
    app.register_blueprint(profile_users_bp)
    app.register_blueprint(admin_bp)
    app.register_blueprint(offboarding_bp)
    app.register_blueprint(google_calendar_bp)
    app.register_blueprint(birthday_bp)
    app.register_blueprint(hubspot_bp)
    app.register_blueprint(turvo_bp)
    app.register_blueprint(bp_candidate_search, url_prefix="")
    app.register_blueprint(hunter_bp)
    app.register_blueprint(public_bonus_bp)
    app.register_blueprint(public_billing_bp)
    app.register_blueprint(public_candidate_references_bp)
    app.register_blueprint(public_reference_feedback_bp)
    app.register_blueprint(reference_feedback_ai_bp)
    app.register_blueprint(cv_review_bp)
    app.register_blueprint(jd_review_bp)
    app.register_blueprint(resume_tracking_bp)
    app.register_blueprint(dashboards_bp)
    app.register_blueprint(dashboard_audit_bp)
    app.register_blueprint(ae_commissions_bp)
    app.register_blueprint(daily_digest_bp)
    app.register_blueprint(sales_snapshot_bp)
    app.register_blueprint(okr_snapshot_bp)
    app.register_blueprint(sales_ae_sheet_bp)
    app.register_blueprint(am_sheet_bp)
    app.register_blueprint(hirex_bp)
    app.register_blueprint(hirex_pipeline_bp)
    app.register_blueprint(hirex_ai_bp)
    app.register_blueprint(hirex_scorecards_bp)
    app.register_blueprint(hirex_public_bp)
    app.register_blueprint(hirex_opp_bp)
    app.register_blueprint(hirex_sourcing_bp)
    app.register_blueprint(hirex_people_bp)
    app.register_blueprint(hirex_chat_bp)
    app.register_blueprint(staffing_bp)
    app.register_blueprint(prospecting_bp)

    # Solo en local: cualquier puerto de loopback. Se activa con VINTTI_LOCAL_DEV=1
    # en backend/.env (gitignored); App Runner nunca tiene esa variable, así que
    # producción sigue aceptando únicamente vinttihub.vintti.com.
    local_dev = os.environ.get('VINTTI_LOCAL_DEV') == '1'
    LOOPBACK_ORIGIN_RE = re.compile(r'^http://(?:localhost|127\.0\.0\.1)(?::\d+)?$')

    @app.after_request
    def apply_cors_headers(response):
        origin = request.headers.get('Origin')
        allowed_origins = ['https://vinttihub.vintti.com', 'http://localhost:5500', 'http://127.0.0.1:5500']

        if local_dev and origin and LOOPBACK_ORIGIN_RE.match(origin):
            allowed_origins.append(origin)

        if origin in allowed_origins:
            response.headers['Access-Control-Allow-Origin'] = origin
            response.headers['Access-Control-Allow-Credentials'] = 'true'

        response.headers['Access-Control-Allow-Methods'] = 'GET,POST,PUT,OPTIONS,PATCH,DELETE'

        response.headers['Access-Control-Allow-Headers'] = 'Content-Type,Authorization,X-User-Email,X-User-Id'
        return response

    return app


app = create_app()

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 8080))
    app.run(host='0.0.0.0', port=port)
